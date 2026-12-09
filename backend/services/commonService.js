//services/commonService.js
import { adminPool } from "../config/adminDb.js";
import { getCompanyPool } from "../config/companyPoolManager.js";

/**
 * Soft-deletes a row (sets is_deleted = TRUE, plus any extra columns in setData).
 */

export async function deleteModule(client, table, table_id, id, whereData = {}, setData = {}) {
    const values = [id];

    let setQuery = `is_deleted = TRUE`;
    let paramIndex = 2;

    for (const [column, value] of Object.entries(setData)) {
        setQuery += `, ${column} = $${paramIndex}`;
        values.push(value);
        paramIndex++;
    }

    let whereQuery = `${table_id} = $1 AND is_deleted = FALSE`; // an already-deleted row counts as not found
    for (const [column, value] of Object.entries(whereData)) {
        whereQuery += ` AND ${column} = $${paramIndex}`;
        values.push(value);
        paramIndex++;
    }

    const query = `
        UPDATE ${table}
        SET ${setQuery}
        WHERE ${whereQuery}
        RETURNING *
    `;
    const result = await client.query(query, values);

    return { result: result.rows };
}

export const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/** Number(v) if finite, else `fallback`. Shared by every document controller
 *  for coercing client-supplied numeric fields (tax %, taxable_amount, ...). */
export const num = (v, fallback = 0) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
};

export async function priceCalculationFromDatabase(client, itemsDetails, payload = {}, applicableOn = null) {
    const taxDetails = Array.isArray(payload.taxDetails) ? payload.taxDetails : [];
    const taxIds = [...new Set(taxDetails.map(tax => Number(tax.tax_id)).filter(Number.isInteger))];
    if (taxDetails.some(tax => !Number.isInteger(Number(tax.tax_id)))) {
        throw Object.assign(new Error("Each selected tax must include a valid tax_id"), { status: 400 });
    }
    if (!taxIds.length) return priceCalculation(itemsDetails, payload);

    const result = await client.query(
        `SELECT tax_id, tax_name, tax_percentage, tax_type, applicable_on
         FROM tax_types
         WHERE tax_id = ANY($1::int[]) AND status = 'active' AND is_deleted = FALSE`,
        [taxIds]
    );
    const taxesById = new Map(result.rows.map(tax => [Number(tax.tax_id), tax]));
    if (taxesById.size !== taxIds.length) {
        throw Object.assign(new Error("One or more selected taxes are invalid or inactive"), { status: 400 });
    }
    const invalidScope = result.rows.some(tax => applicableOn && tax.applicable_on !== applicableOn && tax.applicable_on !== "both");
    if (invalidScope) {
        throw Object.assign(new Error(`Selected tax is not applicable to ${applicableOn} documents`), { status: 400 });
    }

    return priceCalculation(itemsDetails, {
        ...payload,
        taxDetails: taxDetails.map(tax => ({ ...tax, ...taxesById.get(Number(tax.tax_id)) })),
    });
}


/**
 * @param {Array} itemsDetails - line items from the request body
 * @param {object} payload - the document-level request body (for
 *   discount_type/discount_value, shipping_charges, round_off, paid_amount) discount_type:string|null,
 * @returns {{ items: object[], subtotal_amount:number, 
 *   discount_value:number, total_tax_amount:number, shipping_charges:number,
 *   round_off:number, total_amount:number, paid_amount:number, balance_due:number }}
 */
export function priceCalculation(itemsDetails, payload = {}) {
    if (!Array.isArray(itemsDetails) || itemsDetails.length === 0) {
        throw Object.assign(new Error("At least one item is required"), { status: 400 });
    }

    const selectedTaxes = Array.isArray(payload.taxDetails) ? payload.taxDetails : [];
    const itemIdFields = [
        "invoice_item_id", "purchase_invoice_item_id", "purchase_order_item_id",
        "quotation_item_id", "proforma_item_id", "sales_order_item_id", "delivery_challan_item_id",
        "credit_note_item_id", "debit_note_item_id",
    ];
    const getTaxItemIndex = (tax) => {
        for (const field of itemIdFields) {
            const indexValue = tax[`${field.replace("_id", "_index")}`];
            if (indexValue !== undefined && indexValue !== null && indexValue !== "") {
                const index = Number(indexValue);
                if (Number.isInteger(index) && index >= 0 && index < itemsDetails.length) return index;
            }
            const itemId = Number(tax[field]);
            if (Number.isInteger(itemId)) {
                const index = itemsDetails.findIndex(item => Number(item[field]) === itemId);
                if (index >= 0) return index;
            }
        }
        return null;
    };

    const selectedTaxByItem = new Map();
    for (const tax of selectedTaxes) {
        const itemIndex = getTaxItemIndex(tax);
        const taxType = tax.tax_type || "percentage";
        const taxValue = num(tax.tax_percentage, NaN);
        if (!["percentage", "fixed"].includes(taxType) || !Number.isFinite(taxValue) || taxValue < 0
            || (taxType === "percentage" && taxValue > 100)) {
            throw Object.assign(new Error("Selected tax type or value is invalid"), { status: 400 });
        }
        // Document-level tax (no item link): priced from its own taxable_amount below.
        if (itemIndex === null) continue;
        const itemTaxes = selectedTaxByItem.get(itemIndex) || [];
        itemTaxes.push({ tax, taxType, taxValue });
        selectedTaxByItem.set(itemIndex, itemTaxes);
    }

    const pricedItems = itemsDetails.map((it, idx) => {
        const quantity = num(it.quantity, NaN);
        const unitRate = num(it.unit_rate, NaN);

        if (!Number.isFinite(quantity) || quantity <= 0) {
            throw Object.assign(new Error(`Item #${idx + 1}: quantity must be a positive number`), { status: 400 });
        }
        if (!Number.isFinite(unitRate) || unitRate < 0) {
            throw Object.assign(new Error(`Item #${idx + 1}: unit_rate must be a non-negative number`), { status: 400 });
        }

        const grossAmount = round2(quantity * unitRate);

        const discountPercent = num(it.discount_percent, 0);
        const discountFlat = num(it.discount_flat, 0);
        if (discountPercent < 0 || discountPercent > 100) {
            throw Object.assign(new Error(`Item #${idx + 1}: discount_percent must be between 0 and 100`), { status: 400 });
        }
        if (discountFlat < 0) {
            throw Object.assign(new Error(`Item #${idx + 1}: discount_flat cannot be negative`), { status: 400 });
        }
        const discountAmount = discountFlat > 0
            ? round2(Math.min(discountFlat, grossAmount))
            : round2(grossAmount * (discountPercent / 100));

        const taxableAmount = round2(Math.max(grossAmount - discountAmount, 0));

        const selectedItemTaxes = selectedTaxByItem.get(idx) || [];
        const percentageTaxes = selectedItemTaxes.filter(tax => tax.taxType === "percentage");
        const fixedTaxes = selectedItemTaxes.filter(tax => tax.taxType === "fixed");


        // const taxPercent = percentageTaxes.length
        //     ? round2(percentageTaxes.reduce((sum, tax) => sum + tax.taxValue, 0))
        //     : (fixedTaxes.length ? 0 : num(it.tax_percent, 0));
        // if (taxPercent < 0 || taxPercent > 100) {
        //     throw Object.assign(new Error(`Item #${idx + 1}: tax_percent must be between 0 and 100`), { status: 400 });
        // }
        // const taxAmount = round2(
        //     taxableAmount * (taxPercent / 100)
        //     + fixedTaxes.reduce((sum, tax) => sum + tax.taxValue, 0)
        // );
        const defaultTaxPercent = num(it.tax_percent, 0);
        const percentageTaxRate = round2(percentageTaxes.reduce((sum, tax) => sum + tax.taxValue, 0));
        const fixedTaxAmount = round2(fixedTaxes.reduce((sum, tax) => sum + tax.taxValue, 0));

        let taxAmount = 0;
        let taxPercent = defaultTaxPercent;

        if (selectedItemTaxes.length > 0) {
            const percentageTaxAmount = round2(taxableAmount * (percentageTaxRate / 100));
            taxAmount = round2(percentageTaxAmount + fixedTaxAmount);
            if (taxableAmount > 0) {
                taxPercent = round2((taxAmount / taxableAmount) * 100);
            }
        } else {
            taxAmount = round2(taxableAmount * (defaultTaxPercent / 100));
            taxPercent = defaultTaxPercent;
        }

        if (taxPercent < 0 || taxPercent > 100) {
            throw Object.assign(
                new Error(`Item #${idx + 1}: calculated tax_percent must be between 0 and 100`),
                { status: 400 }
            );
        }


        const lineTotal = round2(taxableAmount + taxAmount);

        return {
            item_id: it.item_id || null,
            description: it.description || null,
            quantity,
            hsn_code: it.hsn_code || null,
            unit_id: it.unit_id || null,
            unit_rate: unitRate,
            total_rate: grossAmount,
            discount_percent: discountPercent,
            discount_flat: discountAmount,
            tax_percent: taxPercent,
            tax_amount: taxAmount,
            total_amount: lineTotal,
        };

        
    });

    // const discountType = payload.discount_type === 'percentage' || payload.discount_type === 'flat'
    //     ? payload.discount_type
    //     : null;
    // const discountValue = num(payload.discount_value, 0);
    // const documentDiscount = discountType === 'percentage'
    //     ? round2(subtotalAmount * (discountValue / 100))
    //     : discountType === 'flat'
    //         ? round2(discountValue)
    //         : 0;

    const calculatedTaxDetails = selectedTaxes.map(tax => {
        const itemIndex = getTaxItemIndex(tax);
        const selectedItemTaxes = itemIndex === null ? [] : selectedTaxByItem.get(itemIndex) || [];
        const selectedTax = selectedItemTaxes.find(entry => entry.tax === tax);
        const taxableAmount = itemIndex === null ? num(tax.taxable_amount, 0) : pricedItems[itemIndex].total_rate - pricedItems[itemIndex].discount_flat;
        
        //add
        const safeTaxableAmount = Math.max( taxableAmount, 0 );

        const taxType = selectedTax?.taxType || tax.tax_type || "percentage";
        const taxValue = selectedTax?.taxValue ?? num(tax.tax_percentage, 0);
        return {
            ...tax,
            taxable_amount: round2(safeTaxableAmount),
            tax_type: taxType,
            tax_percentage: taxType === "percentage" 
                ? taxValue
                : round2((taxValue / safeTaxableAmount) * 100 ),
            tax_amount: taxType === "fixed"
                ? round2(taxValue)
                : round2(safeTaxableAmount * (round2(taxValue) / 100)),
        };
    });

    // Tax rows with no item link are stored as document-level taxes; they count
    // toward the header totals on top of the per-line tax.
    const documentTaxAmounts = calculatedTaxDetails
        .filter(tax => getTaxItemIndex(tax) === null)
        .map(tax => tax.tax_amount);

    return {
        items: pricedItems,
        ...documentTotals(pricedItems, documentTaxAmounts, payload),
        taxDetails: calculatedTaxDetails,
    };
}

/**
 * Header totals from already-priced lines (total_rate, discount_flat,
 * tax_amount) plus document-level tax amounts. The single formula shared by
 * priceCalculation (create/update) and recomputeStoredDocumentTotals (line delete).
 */
export function documentTotals(pricedItems, documentTaxAmounts = [], payload = {}) {
    const subtotalAmount = round2(pricedItems.reduce((sum, it) => sum + num(it.total_rate), 0));
    const itemsTaxAmount = round2(pricedItems.reduce((sum, it) => sum + num(it.tax_amount), 0));
    const discountValue = round2(pricedItems.reduce((sum, it) => sum + num(it.discount_flat), 0));
    const documentTaxAmount = round2(documentTaxAmounts.reduce((sum, amount) => sum + num(amount), 0));
    const totalTaxAmount = round2(itemsTaxAmount + documentTaxAmount);

    const shippingCharges = round2(num(payload.shipping_charges, 0));
    if (shippingCharges < 0) {
        throw Object.assign(new Error("shipping_charges cannot be negative"), { status: 400 });
    }
    const roundOff = round2(num(payload.round_off, 0));
    const paidAmount = round2(num(payload.paid_amount, 0));

    const totalAmount = round2(
        subtotalAmount - discountValue + totalTaxAmount + shippingCharges + roundOff
    );
    const balanceDue = round2(totalAmount - paidAmount);

    return {
        subtotal_amount: subtotalAmount,
        discount_value: discountValue,
        total_tax_amount: totalTaxAmount,
        shipping_charges: shippingCharges,
        round_off: roundOff,
        total_amount: totalAmount,
        paid_amount: paidAmount,
        balance_due: balanceDue,
    };
}

/**
 * After a line item is removed, re-derive the header totals from the stored,
 * non-deleted lines and the stored document-level tax rows (no item link),
 * using the same documentTotals() formula as create/update. Table and column
 * names come from controller constants, never from the request.
 *
 * @param {object} cfg { headerTable, headerIdColumn, headerId, companyId,
 *   itemsTable, taxTable, itemIdColumn, hasPayment }
 * @returns {Promise<object|null>} the updated header row
 */
export async function recomputeStoredDocumentTotals(client, cfg) {
    const { headerTable, headerIdColumn, headerId, companyId, itemsTable, taxTable, itemIdColumn, hasPayment } = cfg;

    const header = await client.query(
        `SELECT round_off${hasPayment ? ", shipping_charges, paid_amount" : ""} FROM ${headerTable}
          WHERE ${headerIdColumn} = $1 AND company_id = $2 AND is_deleted = FALSE`,
        [headerId, companyId]
    );
    if (header.rows.length === 0) return null;

    const items = await client.query(
        `SELECT total_rate, discount_flat, tax_amount FROM ${itemsTable}
          WHERE ${headerIdColumn} = $1 AND company_id = $2 AND is_deleted = FALSE`,
        [headerId, companyId]
    );
    const documentTaxes = await client.query(
        `SELECT tax_amount FROM ${taxTable}
          WHERE ${headerIdColumn} = $1 AND ${itemIdColumn} IS NULL AND is_deleted = FALSE`,
        [headerId]
    );

    const totals = documentTotals(items.rows, documentTaxes.rows.map(r => r.tax_amount), header.rows[0]);
    const values = [totals.subtotal_amount, totals.discount_value, totals.total_tax_amount, totals.total_amount];
    let setPayment = "";
    if (hasPayment) {
        values.push(totals.balance_due);
        setPayment = `, balance_due = $${values.length}`;
    }
    values.push(headerId, companyId);
    const updated = await client.query(
        `UPDATE ${headerTable} SET subtotal_amount = $1, discount_value = $2, total_tax_amount = $3,
                total_amount = $4${setPayment}, updated_at = CURRENT_TIMESTAMP
          WHERE ${headerIdColumn} = $${values.length - 1} AND company_id = $${values.length} AND is_deleted = FALSE
          RETURNING *`,
        values
    );
    return updated.rows[0] || null;
}

import { call } from "frappe-ui"

// Copies of Delivery Note Item rows with has_serial_no and has_batch_no from the Item,
// the item's first barcode as ean, and batch_id (the readable batch number).
export async function enrichRows(rows) {
	const itemCodes = [...new Set(rows.map((row) => row.item_code))]
	const batchNames = rows.map((row) => row.batch_no).filter(Boolean)

	// One row per barcode, or one row with barcode null for items without one.
	const items = await call("frappe.client.get_list", {
		doctype: "Item",
		fields: ["name", "has_serial_no", "has_batch_no", "barcodes.barcode"],
		filters: [["name", "in", itemCodes]],
		limit_page_length: 0,
	})
	const batches = batchNames.length
		? await call("frappe.client.get_list", {
				doctype: "Batch",
				fields: ["name", "batch_id"],
				filters: [["name", "in", batchNames]],
				limit_page_length: 0,
			})
		: []

	const itemByCode = {}
	for (const item of items) {
		if (!itemByCode[item.name] || (!itemByCode[item.name].barcode && item.barcode)) itemByCode[item.name] = item
	}
	const batchIdByName = {}
	for (const batch of batches) batchIdByName[batch.name] = batch.batch_id

	return rows.map((row) => ({
		...row,
		has_serial_no: itemByCode[row.item_code].has_serial_no,
		has_batch_no: itemByCode[row.item_code].has_batch_no,
		batch_id: row.batch_no ? batchIdByName[row.batch_no] : "",
		ean: itemByCode[row.item_code].barcode || "",
	}))
}

export function splitSerials(text) {
	return (text || "")
		.split("\n")
		.map((serial) => serial.trim())
		.filter(Boolean)
}

export function formatQty(row) {
	return `${row.qty} ${row.uom}`
}

// "PICK-001 · EAN 4006381333931", or just the item code without a barcode.
export function itemIdentity(row) {
	return row.ean ? `${row.item_code} · EAN ${row.ean}` : row.item_code
}

// Removes one item row from a draft Delivery Note (nothing of it could be picked).
export async function removeNoteRow(noteName, rowName) {
	const note = await call("frappe.client.get", { doctype: "Delivery Note", name: noteName })
	note.items = note.items.filter((row) => row.name !== rowName)
	await call("frappe.client.save", { doc: note })
}

// Puts newSerialName in place of oldSerialName in a submitted Stock Reservation Entry.
// ERPNext does not allow editing the serial of an existing row, so the row is replaced.
export async function replaceReservedSerial(reservation, oldSerialName, newSerialName) {
	const doc = await call("frappe.client.get", { doctype: "Stock Reservation Entry", name: reservation })
	doc.sb_entries = doc.sb_entries.map((entry) =>
		entry.serial_no === oldSerialName
			? { doctype: "Serial and Batch Entry", serial_no: newSerialName, qty: entry.qty, warehouse: entry.warehouse }
			: entry,
	)
	await call("frappe.client.save", { doc })
}
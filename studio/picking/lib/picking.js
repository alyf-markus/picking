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

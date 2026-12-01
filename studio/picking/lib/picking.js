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

// Return to a page without growing the history: go back when it is the previous entry,
// else replace the current one. The back button then never leads to a page that is done.
export function returnTo(router, location) {
	const target = router.resolve(location).fullPath
	if (window.history.state?.back === target) router.back()
	else router.replace(location)
}

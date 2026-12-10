import frappe
from erpnext.stock.doctype.serial_and_batch_bundle.serial_and_batch_bundle import get_batch_qty_for_stock
from erpnext.utilities.transaction_base import get_whole_number_uoms
from frappe.utils import flt, get_fullname

CLOSED_RESERVATION_STATUSES = ["Delivered", "Cancelled", "Closed"]
# Values of the Select fields in Picking Settings.
START_FROM_ORDERS = "Sales Orders"
PARTIAL_DELIVER_AVAILABLE = "Deliver available quantity"
CAPTURE_SCAN_ONLY = "Scan only"
# ERPNext refuses to save a Delivery Note against a Sales Order with one of these statuses.
HELD_ORDER_STATUSES = ["On Hold", "Closed"]


@frappe.whitelist()
def get_worklist(warehouse: str) -> dict:
	"""Draft Delivery Notes or open Sales Orders of a warehouse with their picking status.

	Status per row: deliverable, partial (orders only), blocked, in_progress (a note claimed
	by a picker, or an order with a draft note) or ready (every line of the note picked). Stock is handed out in date order,
	so an earlier note or order is served before a later one.
	"""
	frappe.has_permission("Delivery Note", "read", throw=True)
	frappe.has_permission("Warehouse", "read", warehouse, throw=True)
	settings = frappe.get_single("Picking Settings")
	order_mode = settings.start_from == START_FROM_ORDERS
	allow_partial = settings.partial_delivery == PARTIAL_DELIVER_AVAILABLE

	pool = StockPool(warehouse)
	notes = get_draft_notes(warehouse)
	if order_mode:
		rows = get_order_rows(warehouse, notes, pool, allow_partial)
	else:
		rows = get_note_rows(notes, pool)
	return {"order_mode": order_mode, "allow_partial": allow_partial, "rows": rows}


class StockPool:
	"""Stock of one warehouse that is still free to pick.

	`free` is stock that no order holds. Stock reserved for a Sales Order only counts for
	that order. `take` hands out the order's own reservation first, then free stock.
	"""

	def __init__(self, warehouse: str):
		bins = frappe.get_all(
			"Bin",
			filters={"warehouse": warehouse},
			fields=["item_code", "actual_qty", "reserved_stock"],
		)
		self.free = {bin.item_code: bin.actual_qty - bin.reserved_stock for bin in bins}

		reservations = frappe.get_all(
			"Stock Reservation Entry",
			filters=[
				["warehouse", "=", warehouse],
				["voucher_type", "=", "Sales Order"],
				["docstatus", "=", 1],
				["status", "not in", CLOSED_RESERVATION_STATUSES],
			],
			fields=["voucher_no", "item_code", "reserved_qty", "delivered_qty"],
		)
		self.reserved = {}
		for reservation in reservations:
			key = (reservation.voucher_no, reservation.item_code)
			self.reserved[key] = self.reserved.get(key, 0) + reservation.reserved_qty - reservation.delivered_qty

	def available(self, item_code: str, sales_orders: set) -> float:
		own = sum(self.reserved.get((sales_order, item_code), 0) for sales_order in sales_orders)
		return self.free.get(item_code, 0) + own

	def take(self, item_code: str, qty: float, sales_orders: set):
		for sales_order in sales_orders:
			own = min(qty, self.reserved.get((sales_order, item_code), 0))
			self.reserved[(sales_order, item_code)] = self.reserved.get((sales_order, item_code), 0) - own
			qty -= own
		self.free[item_code] = self.free.get(item_code, 0) - qty


def get_draft_notes(warehouse: str) -> list[dict]:
	"""Draft Delivery Notes with lines from the warehouse, oldest first, with their needs per item."""
	lines = frappe.get_all(
		"Delivery Note",
		filters=[
			["Delivery Note", "docstatus", "=", 0],
			["Delivery Note", "is_return", "=", 0],
			["Delivery Note Item", "warehouse", "=", warehouse],
		],
		fields=[
			"name",
			"customer_name",
			"posting_date",
			"picking_user",
			"items.item_code",
			"items.stock_qty",
			"items.has_item_scanned",
			"items.picked_by",
			"items.against_sales_order",
		],
		order_by="posting_date asc, name asc",
	)

	# Services and product bundle parents have no stock: they are delivered without a pick.
	non_stock_items = get_non_stock_items({line.item_code for line in lines})
	held_orders = set(
		frappe.get_all(
			"Sales Order",
			filters={
				"name": ["in", list({line.against_sales_order for line in lines if line.against_sales_order})],
				"status": ["in", HELD_ORDER_STATUSES],
			},
			pluck="name",
		)
	)

	notes = {}
	for line in lines:
		if line.item_code in non_stock_items:
			continue
		note = notes.setdefault(
			line.name,
			{
				"name": line.name,
				"customer_name": line.customer_name,
				"date": line.posting_date,
				"picking_user": line.picking_user,
				"on_hold": False,
				"needed": {},
				"sales_orders": {},
				"line_count": 0,
				"picked_count": 0,
				"picked_by": set(),
			},
		)
		note["line_count"] += 1
		note["on_hold"] = note["on_hold"] or line.against_sales_order in held_orders
		note["picked_count"] += line.has_item_scanned
		if line.has_item_scanned and line.picked_by:
			note["picked_by"].add(line.picked_by)
		note["needed"][line.item_code] = note["needed"].get(line.item_code, 0) + line.stock_qty
		orders = note["sales_orders"].setdefault(line.item_code, set())
		if line.against_sales_order:
			orders.add(line.against_sales_order)
	return list(notes.values())


def get_non_stock_items(item_codes: set) -> set:
	if not item_codes:
		return set()
	return set(
		frappe.get_all("Item", filters={"name": ["in", list(item_codes)], "is_stock_item": 0}, pluck="name")
	)


def get_note_rows(notes: list[dict], pool: StockPool) -> list[dict]:
	rows = []
	for note in notes:
		missing = [
			item_code
			for item_code, qty in note["needed"].items()
			if qty > pool.available(item_code, note["sales_orders"][item_code])
		]
		all_picked = note["picked_count"] == note["line_count"]
		# A note of a held order cannot be saved, so it gets no stock.
		if not note["on_hold"] and (all_picked or not missing):
			take_note(pool, note)

		status = "deliverable"
		if note["on_hold"]:
			status = "on_hold"
		elif all_picked:
			status = "ready"
		elif note["picking_user"]:
			status = "in_progress"
		elif missing:
			status = "blocked"
		rows.append(
			{
				"kind": "note",
				"name": note["name"],
				"customer_name": note["customer_name"],
				"date": note["date"],
				"line_count": note["line_count"],
				"picked_count": note["picked_count"],
				"missing_count": len(missing),
				"status": status,
				"picked_by_names": get_full_names(note["picked_by"]),
				**get_picker(note["picking_user"]),
			}
		)
	return rows


def get_picker(user: str | None) -> dict:
	return {"picking_user": user, "picking_user_name": get_fullname(user) if user else None}


def get_full_names(users: set) -> list[str]:
	return sorted(get_fullname(user) for user in users)


def take_note(pool: StockPool, note: dict):
	for item_code, qty in note["needed"].items():
		pool.take(item_code, qty, note["sales_orders"][item_code])


def get_order_rows(warehouse: str, notes: list[dict], pool: StockPool, allow_partial: bool) -> list[dict]:
	# Draft notes are work in progress: their stock is spoken for before any open order.
	draft_by_order = {}
	for note in notes:
		if not note["on_hold"]:
			take_note(pool, note)
		for sales_orders in note["sales_orders"].values():
			for sales_order in sales_orders:
				draft_by_order.setdefault(sales_order, note)

	rows = []
	for order in get_open_orders(warehouse):
		draft = draft_by_order.get(order["name"])
		own_orders = {order["name"]}
		free_by_item = {item_code: pool.available(item_code, own_orders) for item_code in order["needed"]}
		missing = [item_code for item_code, qty in order["needed"].items() if qty > free_by_item[item_code]]
		any_available = any(qty > 0 for qty in free_by_item.values())

		if draft:
			status = "ready" if draft["picked_count"] == draft["line_count"] else "in_progress"
		elif missing and any_available:
			status = "partial"
		elif missing:
			status = "blocked"
		else:
			status = "deliverable"

		if not draft and (status == "deliverable" or (status == "partial" and allow_partial)):
			for item_code, qty in order["needed"].items():
				pool.take(item_code, min(qty, max(free_by_item[item_code], 0)), own_orders)

		rows.append(
			{
				"kind": "order",
				"name": order["name"],
				"customer_name": order["customer_name"],
				"date": order["date"],
				"line_count": draft["line_count"] if draft else order["line_count"],
				"pickable_count": draft["line_count"] if draft else count_pickable_lines(order, free_by_item),
				"picked_count": draft["picked_count"] if draft else 0,
				"missing_count": len(missing),
				"status": status,
				"draft_note": draft["name"] if draft else None,
				"picked_by_names": get_full_names(draft["picked_by"]) if draft else [],
				**get_picker(draft["picking_user"] if draft else None),
				"free_by_item": free_by_item,
			}
		)
	return rows


def count_pickable_lines(order: dict, free_by_item: dict) -> int:
	"""Lines that get stock when a note is made from the order, handed out in line order
	like `create_note_from_order` does."""
	remaining = dict(free_by_item)
	whole_number_uoms = get_whole_number_uoms([uom for _item, _qty, _factor, uom in order["lines"]])
	count = 0
	for item_code, pending_qty, conversion_factor, uom in order["lines"]:
		stock_qty = get_cut_stock_qty(
			pending_qty, remaining[item_code], conversion_factor, uom in whole_number_uoms
		)
		if stock_qty > 0:
			remaining[item_code] -= stock_qty
			count += 1
	return count


def get_cut_stock_qty(pending_qty: float, free_qty: float, conversion_factor: float, whole_units: bool) -> float:
	"""Stock qty of a line cut to the free stock. A unit that must be a whole number (e.g. a box
	of 6) is cut to whole units, so 7 free pieces give 1 box."""
	stock_qty = min(pending_qty, max(free_qty, 0))
	if whole_units:
		stock_qty = flt(stock_qty / conversion_factor, 6) // 1 * conversion_factor
	return stock_qty


def get_open_orders(warehouse: str) -> list[dict]:
	"""Submitted Sales Orders with undelivered lines from the warehouse, by delivery date."""
	lines = frappe.get_all(
		"Sales Order",
		filters=[
			["Sales Order", "docstatus", "=", 1],
			["Sales Order", "status", "not in", ["Closed", "On Hold", "Completed"]],
			["Sales Order", "per_delivered", "<", 100],
			["Sales Order Item", "warehouse", "=", warehouse],
			# Services, bundle parents and drop-ship lines are not picked from this warehouse.
			["Sales Order Item", "is_stock_item", "=", 1],
			["Sales Order Item", "delivered_by_supplier", "=", 0],
		],
		fields=[
			"name",
			"customer_name",
			"delivery_date",
			"items.item_code",
			"items.stock_qty",
			"items.delivered_qty",
			"items.conversion_factor",
			"items.uom",
		],
		order_by="delivery_date asc, name asc, `tabSales Order Item`.idx asc",
	)

	orders = {}
	for line in lines:
		pending_qty = line.stock_qty - line.delivered_qty * line.conversion_factor
		if pending_qty <= 0:
			continue
		order = orders.setdefault(
			line.name,
			{
				"name": line.name,
				"customer_name": line.customer_name,
				"date": line.delivery_date,
				"needed": {},
				"lines": [],
				"line_count": 0,
			},
		)
		order["line_count"] += 1
		order["lines"].append((line.item_code, pending_qty, line.conversion_factor, line.uom))
		order["needed"][line.item_code] = order["needed"].get(line.item_code, 0) + pending_qty
	return list(orders.values())


@frappe.whitelist()
def get_note(delivery_note: str) -> dict:
	"""A Delivery Note with its lines as the picker sees them: item flags, first barcode
	and readable batch numbers, and whether the app may submit it."""
	note = frappe.get_doc("Delivery Note", delivery_note)
	note.check_permission("read")
	item_codes = list({line.item_code for line in note.items})
	items = {
		item.name: item
		for item in frappe.get_all(
			"Item",
			filters={"name": ["in", item_codes]},
			fields=["name", "has_serial_no", "has_batch_no", "is_stock_item"],
		)
	}
	barcodes = {}
	for barcode in frappe.get_all(
		"Item Barcode",
		filters={"parent": ["in", item_codes], "parenttype": "Item"},
		fields=["parent", "barcode"],
		order_by="idx",
	):
		barcodes.setdefault(barcode.parent, barcode.barcode)

	return {
		"name": note.name,
		"customer_name": note.customer_name,
		"posting_date": note.posting_date,
		"warehouse": note.set_warehouse or (note.items[0].warehouse if note.items else None),
		"docstatus": note.docstatus,
		"allow_submit": frappe.db.get_single_value("Picking Settings", "allow_submit"),
		# Opening a note does not claim it; the first pick does (actions.lock_claimed_note).
		"claim": {
			**get_picker(note.picking_user),
			"picking_started_at": note.picking_started_at,
			"claimed_by_me": note.picking_user == frappe.session.user,
		},
		"lines": [
			{
				"name": line.name,
				"item_code": line.item_code,
				"item_name": line.item_name,
				"qty": line.qty,
				"uom": line.uom,
				"has_item_scanned": line.has_item_scanned,
				"picked_by_name": get_fullname(line.picked_by) if line.picked_by else None,
				"picked_at": line.picked_at,
				"shortfall_reason": line.shortfall_reason,
				"serial_no": line.serial_no,
				"batch_no": line.batch_no,
				"batch_id": frappe.db.get_value("Batch", line.batch_no, "batch_id") if line.batch_no else None,
				"has_serial_no": items[line.item_code].has_serial_no,
				"has_batch_no": items[line.item_code].has_batch_no,
				# Services and bundle parents are delivered without a pick.
				"needs_pick": items[line.item_code].is_stock_item,
				"ean": barcodes.get(line.item_code),
			}
			for line in note.items
		],
	}


@frappe.whitelist()
def get_line(delivery_note: str, row: str) -> dict:
	"""One Delivery Note line with what the picker needs: item data, settings and the
	serial numbers or batches in the warehouse with their reservations."""
	note = frappe.get_doc("Delivery Note", delivery_note)
	note.check_permission("read")
	line = next(item for item in note.items if item.name == row)
	item = frappe.db.get_value(
		"Item", line.item_code, ["item_name", "has_serial_no", "has_batch_no", "image"], as_dict=True
	)
	settings = frappe.get_single("Picking Settings")
	reservations = get_reserved_entries(line.warehouse, line.item_code)

	return {
		"name": line.name,
		"delivery_note": note.name,
		"item_code": line.item_code,
		"item_name": item.item_name,
		"image": item.image,
		"ean": frappe.db.get_value("Item Barcode", {"parent": line.item_code}, "barcode", order_by="idx"),
		"has_serial_no": item.has_serial_no,
		"has_batch_no": item.has_batch_no,
		"qty": line.qty,
		"uom": line.uom,
		"stock_qty": line.stock_qty,
		"conversion_factor": line.conversion_factor,
		"warehouse": line.warehouse,
		"sales_order": line.against_sales_order,
		# Serials prefilled from the order (e.g. its reservation) are not picked yet: the
		# picker scans as many as the qty needs.
		"serial_nos": split_serials(line.serial_no) if line.has_item_scanned else [],
		"batch_no": line.batch_no,
		"batch_id": frappe.db.get_value("Batch", line.batch_no, "batch_id") if line.batch_no else None,
		"has_item_scanned": line.has_item_scanned,
		"capture_mode": settings.capture_mode,
		"allow_serial_override": settings.allow_serial_override,
		"shortfall_reasons": get_shortfall_reasons(),
		"serials": get_serials(line, reservations) if item.has_serial_no else [],
		"batches": get_batches(line, reservations) if item.has_batch_no else [],
	}


@frappe.whitelist()
def get_translations() -> dict:
	"""This app's translations for the user's language, for the Studio pages."""
	from frappe.translate import get_translations_from_apps

	return {"lang": frappe.local.lang, "messages": get_translations_from_apps(frappe.local.lang, ["picking"])}


def get_shortfall_reasons() -> list[str]:
	"""The reasons a picker can give for a shortfall, one per line in Picking Settings."""
	text = frappe.db.get_single_value("Picking Settings", "shortfall_reasons") or ""
	return [reason.strip() for reason in text.split("\n") if reason.strip()]


def split_serials(text: str | None) -> list[str]:
	return [serial.strip() for serial in (text or "").split("\n") if serial.strip()]


def get_reserved_entries(warehouse: str, item_code: str) -> list[dict]:
	"""Serial numbers and batches that open reservations hold for an item in a warehouse."""
	entries = frappe.get_all(
		"Stock Reservation Entry",
		filters=[
			["warehouse", "=", warehouse],
			["item_code", "=", item_code],
			["voucher_type", "=", "Sales Order"],
			["docstatus", "=", 1],
			["status", "not in", CLOSED_RESERVATION_STATUSES],
		],
		fields=[
			"name",
			"voucher_no",
			"sb_entries.serial_no",
			"sb_entries.batch_no",
			"sb_entries.qty",
			"sb_entries.delivered_qty",
		],
	)
	return [entry for entry in entries if entry.qty and entry.qty > entry.delivered_qty]


def get_serials(line, reservations: list[dict]) -> list[dict]:
	"""Active serial numbers of the item in the warehouse.

	`reserved_for` names the Sales Order that holds the serial, `taken_on` another draft
	Delivery Note that already lists it.
	"""
	reservation_by_serial = {entry.serial_no: entry for entry in reservations if entry.serial_no}
	taken_on = get_serials_on_other_drafts(line)
	serials = frappe.get_all(
		"Serial No",
		filters={"item_code": line.item_code, "warehouse": line.warehouse, "status": "Active"},
		fields=["name", "serial_no"],
		order_by="serial_no asc",
	)
	result = []
	for serial in serials:
		reservation = reservation_by_serial.get(serial.name)
		result.append(
			{
				"name": serial.name,
				"serial_no": serial.serial_no,
				"reserved_for": reservation.voucher_no if reservation else None,
				"reservation": reservation.name if reservation else None,
				"taken_on": taken_on.get(serial.serial_no),
			}
		)
	return result


def get_serials_on_other_drafts(line) -> dict:
	"""Serial numbers on other draft Delivery Note lines of the item, as {serial_no: note}."""
	rows = frappe.get_all(
		"Delivery Note",
		filters=[
			["Delivery Note", "docstatus", "=", 0],
			["Delivery Note Item", "item_code", "=", line.item_code],
			["Delivery Note Item", "name", "!=", line.name],
			["Delivery Note Item", "serial_no", "is", "set"],
		],
		fields=["name", "items.serial_no"],
	)
	return {serial_no: row.name for row in rows for serial_no in split_serials(row.serial_no)}


def get_batches(line, reservations: list[dict]) -> list[dict]:
	"""Batches with stock in the warehouse. `free_qty` leaves out what other orders hold."""
	# get_batch_qty would require read access on Batch, which pickers don't have.
	stock = get_batch_qty_for_stock(item_code=line.item_code, warehouse=line.warehouse, ignore_reserved_stock=True)
	result = []
	for batch in stock:
		if batch.qty <= 0:
			continue
		held_by_others = sum(
			entry.qty - entry.delivered_qty
			for entry in reservations
			if entry.batch_no == batch.batch_no and entry.voucher_no != line.against_sales_order
		)
		reserved_for_own = any(
			entry.batch_no == batch.batch_no and entry.voucher_no == line.against_sales_order
			for entry in reservations
		)
		result.append(
			{
				"name": batch.batch_no,
				"batch_id": frappe.db.get_value("Batch", batch.batch_no, "batch_id"),
				"qty": batch.qty,
				"free_qty": batch.qty - held_by_others,
				"reserved_for_own": reserved_for_own,
			}
		)
	return result

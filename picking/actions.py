import frappe
from erpnext.selling.doctype.sales_order.sales_order import make_delivery_note
from erpnext.utilities.transaction_base import get_whole_number_uoms
from frappe import _
from frappe.desk.form.assign_to import notify_assignment
from frappe.utils import flt, now_datetime, sbool
from frappe.utils.user import get_users_with_role

from picking.api import (
	StockPool,
	get_batches,
	get_cut_stock_qty,
	get_draft_notes,
	get_non_stock_items,
	get_order_rows,
	get_picker,
	get_reserved_entries,
	get_serials_on_other_drafts,
	get_shortfall_reasons,
)
from picking.install import PICKER_ROLE

# Write actions of the picking app. The picker needs read access to the Delivery Note;
# the changes themselves run with elevated rights, because pickers get no direct write
# access to Delivery Notes or Stock Reservation Entries.


@frappe.whitelist()
def claim_note(delivery_note: str, take_over: bool = False) -> dict:
	"""Mark the note as being picked by the current user. Another user's claim is only
	replaced with `take_over`."""
	note = lock_note(delivery_note)
	user = frappe.session.user
	if note.picking_user and note.picking_user != user and not sbool(take_over):
		return {"claimed": False, "picking_started_at": note.picking_started_at, **get_picker(note.picking_user)}
	if note.picking_user != user:
		set_claim(note, user)
	return {"claimed": True, "picking_started_at": note.picking_started_at, **get_picker(user)}


@frappe.whitelist()
def release_note(delivery_note: str, only_if_unpicked: bool = False):
	"""Remove the current user's claim, e.g. after only looking at the note. With
	`only_if_unpicked` the claim stays when the user has already picked a line."""
	note = lock_note(delivery_note)
	user = frappe.session.user
	if note.picking_user and note.picking_user != user:
		frappe.throw(_("Nur {0} kann den Lieferschein freigeben.").format(note.picking_user))
	if not note.picking_user:
		return
	if sbool(only_if_unpicked) and any(line.has_item_scanned and line.picked_by == user for line in note.items):
		return
	set_claim(note, None)


@frappe.whitelist()
def scan(delivery_note: str, row: str, code: str, qty: float | None = None, serial_nos: list | None = None) -> dict:
	"""Resolve a scanned code for a line without saving the line: serial number first,
	then batch, then item code or barcode. An accepted scan is noted on the line, which
	the capture mode "Nur Scan" requires before confirming."""
	note = lock_claimed_note(delivery_note)
	line = get_row(note, row)
	result = resolve_code(line, code.strip(), flt(qty) or line.qty, parse_list(serial_nos))
	if result["accepted"]:
		frappe.db.set_value("Delivery Note Item", line.name, "scanned_at", now_datetime(), update_modified=False)
	return result


@frappe.whitelist()
def confirm_line(
	delivery_note: str,
	row: str,
	qty: float,
	serial_nos: list | None = None,
	batch_no: str | None = None,
	shortfall_reason: str | None = None,
):
	"""Save a picked line. Less than the line's qty is a shortfall: it needs one of the
	configured reasons, the line is cut and the configured recipients get a ToDo. A free serial number may replace one that is
	reserved for the line's order when the settings allow it."""
	qty = flt(qty)
	serial_nos = parse_list(serial_nos)
	note = lock_claimed_note(delivery_note)
	line = get_row(note, row)
	settings = frappe.get_single("Picking Settings")
	item = get_item_flags(line.item_code)

	if qty <= 0 or qty > line.qty:
		frappe.throw(_("Die Menge muss zwischen 0 und {0} liegen.").format(line.qty))
	if settings.capture_mode == "Nur Scan" and not line.scanned_at:
		frappe.throw(_("Bitte die Position zuerst scannen."))
	is_shortfall = qty < line.qty
	if is_shortfall:
		check_shortfall_reason(shortfall_reason)

	stock_qty = qty * line.conversion_factor
	replacements = []
	if item.has_serial_no:
		if len(serial_nos) != stock_qty:
			frappe.throw(_("Es werden {0} Seriennummern gebraucht.").format(stock_qty))
		problem, replacements = check_serials(line, serial_nos, stock_qty, settings.allow_serial_override)
		throw_if(problem)
	if item.has_batch_no:
		throw_if(check_batch(line, batch_no, stock_qty) if batch_no else _("Bitte eine Charge erfassen."))

	ordered_qty = line.qty
	frappe.db.savepoint("picking_confirm")
	try:
		for old_serial, new_serial, reservation in replacements:
			replace_reserved_serial(reservation, old_serial, new_serial)
		line.qty = qty
		line.has_item_scanned = 1
		line.picked_by = frappe.session.user
		line.picked_at = now_datetime()
		line.shortfall_reason = shortfall_reason if is_shortfall else None
		if item.has_serial_no or item.has_batch_no:
			line.use_serial_batch_fields = 1
		if item.has_serial_no:
			line.serial_no = "\n".join(serial_nos)
		if item.has_batch_no:
			line.batch_no = batch_no
		save_as_picker(note)
		if is_shortfall:
			notify_shortfall(note, line, ordered_qty, qty, shortfall_reason)
	except Exception:
		frappe.db.rollback(save_point="picking_confirm")
		raise


@frappe.whitelist()
def remove_line(delivery_note: str, row: str, shortfall_reason: str | None = None):
	"""Drop a line of which nothing could be picked, and report it as a shortfall."""
	check_shortfall_reason(shortfall_reason)
	note = lock_claimed_note(delivery_note)
	line = get_row(note, row)
	if len(note.items) == 1:
		frappe.throw(_("Die letzte Position eines Lieferscheins kann nicht entfernt werden."))
	note.remove(line)
	save_as_picker(note)
	notify_shortfall(note, line, line.qty, 0, shortfall_reason)


@frappe.whitelist()
def reset_line(delivery_note: str, row: str):
	"""Undo the pick of a line. A line from a Sales Order gets the order's open qty back.
	A serial number reservation that was replaced while picking stays replaced."""
	note = lock_claimed_note(delivery_note)
	line = get_row(note, row)
	if line.so_detail:
		ordered, delivered = frappe.db.get_value("Sales Order Item", line.so_detail, ["qty", "delivered_qty"])
		line.qty = ordered - delivered
	line.has_item_scanned = 0
	line.picked_by = None
	line.picked_at = None
	line.shortfall_reason = None
	line.scanned_at = None
	line.serial_no = ""
	line.batch_no = None
	line.use_serial_batch_fields = 0
	save_as_picker(note)


@frappe.whitelist()
def submit_note(delivery_note: str):
	if not frappe.db.get_single_value("Picking Settings", "allow_submit"):
		frappe.throw(_("Das Buchen in der Picking-App ist nicht freigegeben."))
	note = lock_claimed_note(delivery_note)
	non_stock_items = get_non_stock_items({line.item_code for line in note.items})
	if not all(line.has_item_scanned or line.item_code in non_stock_items for line in note.items):
		frappe.throw(_("Es sind noch nicht alle Positionen gepickt."))
	note.picking_user = None
	note.picking_started_at = None
	note.flags.ignore_permissions = True
	note.submit()


@frappe.whitelist()
def create_note_from_order(sales_order: str, warehouse: str) -> str:
	"""Draft Delivery Note for the order's lines from the warehouse, claimed by the
	current user. A partial delivery is cut to the free stock. Returns the note's name;
	an existing draft for the order is returned instead of a new one."""
	check_can_pick()
	frappe.has_permission("Sales Order", "read", sales_order, throw=True)
	frappe.has_permission("Warehouse", "read", warehouse, throw=True)
	# Two pickers starting the same order: the second waits here and then gets the first one's note.
	frappe.db.get_value("Sales Order", sales_order, "name", for_update=True)
	allow_partial = frappe.db.get_single_value("Picking Settings", "partial_delivery") == "Verfügbare Menge liefern"
	rows = get_order_rows(warehouse, get_draft_notes(warehouse), StockPool(warehouse), allow_partial)
	order = next((row for row in rows if row["name"] == sales_order), None)
	if not order:
		frappe.throw(_("Auftrag {0} hat keine offenen Positionen im Lager {1}.").format(sales_order, warehouse))
	if order["draft_note"]:
		return order["draft_note"]
	if order["status"] != "deliverable" and not (order["status"] == "partial" and allow_partial):
		frappe.throw(_("Auftrag {0} ist nicht vollständig lieferbar.").format(sales_order))

	# The mapper checks "create" on its target; pickers get the note through this method only.
	target = frappe.new_doc("Delivery Note")
	target.flags.ignore_permissions = True
	note = make_delivery_note(sales_order, target)
	remaining = dict(order["free_by_item"])
	non_stock_items = get_non_stock_items({line.item_code for line in note.items})
	whole_number_uoms = get_whole_number_uoms([line.uom for line in note.items])
	items = []
	for line in note.items:
		if line.warehouse != warehouse:
			continue
		if order["status"] == "partial" and line.item_code not in non_stock_items:
			stock_qty = get_cut_stock_qty(
				line.stock_qty, remaining.get(line.item_code, 0), line.conversion_factor, line.uom in whole_number_uoms
			)
			if stock_qty <= 0:
				continue
			remaining[line.item_code] -= stock_qty
			line.qty = stock_qty / line.conversion_factor
		items.append(line)
	note.set("items", items)
	note.picking_user = frappe.session.user
	note.picking_started_at = now_datetime()
	note.flags.ignore_permissions = True
	note.insert()
	return note.name


def lock_note(name: str):
	"""The draft Delivery Note, locked until the end of the request."""
	note = frappe.get_doc("Delivery Note", name, for_update=True)
	note.check_permission("read")
	check_can_pick()
	if note.docstatus != 0:
		frappe.throw(_("Lieferschein {0} ist kein Entwurf mehr.").format(name))
	return note


def check_can_pick():
	"""Picking writes with elevated rights, so it needs the picker role or write access to Delivery Notes."""
	if PICKER_ROLE not in frappe.get_roles() and not frappe.has_permission("Delivery Note", "write"):
		frappe.throw(_("Zum Picken fehlt die Rolle {0}.").format(PICKER_ROLE), frappe.PermissionError)


def lock_claimed_note(name: str):
	"""Like lock_note, but the note must not be claimed by someone else. An unclaimed
	note is claimed by the current user."""
	note = lock_note(name)
	user = frappe.session.user
	if note.picking_user and note.picking_user != user:
		frappe.throw(_("Lieferschein {0} ist in Bearbeitung von {1}.").format(name, note.picking_user))
	if not note.picking_user:
		set_claim(note, user)
	return note


def set_claim(note, user: str | None):
	# Not a change of the document: office users who have it open must not get "modified".
	note.db_set(
		{"picking_user": user, "picking_started_at": now_datetime() if user else None}, update_modified=False
	)


def get_row(note, row: str):
	line = next((line for line in note.items if line.name == row), None)
	if not line:
		frappe.throw(_("Position {0} gehört nicht zu Lieferschein {1}.").format(row, note.name))
	return line


def save_as_picker(note):
	note.flags.ignore_permissions = True
	note.save()


def get_item_flags(item_code: str):
	return frappe.db.get_value("Item", item_code, ["has_serial_no", "has_batch_no"], as_dict=True)


def parse_list(value) -> list:
	return frappe.parse_json(value) if isinstance(value, str) else list(value or [])


def check_shortfall_reason(reason: str | None):
	if not reason:
		frappe.throw(_("Bitte einen Grund für die Fehlmenge wählen."))
	if reason not in get_shortfall_reasons():
		frappe.throw(_("{0} ist kein eingestellter Grund für Fehlmengen.").format(reason))


def throw_if(problem: str | None):
	if problem:
		frappe.throw(problem)


def resolve_code(line, code: str, qty: float, serial_nos: list[str]) -> dict:
	item = get_item_flags(line.item_code)
	stock_qty = qty * line.conversion_factor

	serial = find_serial(code) if item.has_serial_no else None
	if serial:
		if serial.serial_no in serial_nos:
			return rejected(_("Seriennummer {0} ist schon erfasst.").format(serial.serial_no), "amber")
		allow_override = frappe.db.get_single_value("Picking Settings", "allow_serial_override")
		problem, replacements = check_serials(line, [*serial_nos, serial.serial_no], stock_qty, allow_override)
		if problem:
			return rejected(problem)
		replaced = next((old for old, new, _reservation in replacements if new == serial.name), None)
		message = _("Seriennummer {0} erfasst.").format(serial.serial_no)
		if replaced:
			message = _("Seriennummer {0} ersetzt die reservierte {1}. Die alte wird beim Speichern frei.").format(
				serial.serial_no, frappe.db.get_value("Serial No", replaced, "serial_no")
			)
		return accepted("serial", message, "amber" if replaced else "green", serial_no=serial.serial_no)

	batch = find_batch(code) if item.has_batch_no else None
	if batch:
		problem = check_batch(line, batch.name, stock_qty)
		if problem:
			return rejected(problem)
		message = _("Charge {0} erfasst.").format(batch.batch_id)
		return accepted("batch", message, "green", batch_no=batch.name, batch_id=batch.batch_id)

	item_code = code if code == line.item_code else find_item_by_barcode(code)
	if not item_code:
		return rejected(_("Code {0} wurde nicht gefunden.").format(code))
	if item_code != line.item_code:
		return rejected(_("Code {0} gehört zu Artikel {1}, nicht zu dieser Position.").format(code, item_code))
	if item.has_serial_no:
		return rejected(_("Artikel erkannt. Bitte die Seriennummer scannen."), "amber")
	if item.has_batch_no:
		return rejected(_("Artikel erkannt. Bitte die Charge scannen."), "amber")
	return accepted("item", _("Artikel erkannt."), "green")


def accepted(kind: str, message: str, theme: str, **values) -> dict:
	return {"accepted": True, "kind": kind, "message": message, "theme": theme, **values}


def rejected(message: str, theme: str = "red") -> dict:
	return {"accepted": False, "message": message, "theme": theme}


def find_serial(code: str):
	rows = frappe.get_all(
		"Serial No", or_filters={"serial_no": code, "name": code}, fields=["name", "serial_no"], limit=1
	)
	return rows[0] if rows else None


def find_batch(code: str):
	rows = frappe.get_all("Batch", or_filters={"batch_id": code, "name": code}, fields=["name", "batch_id"], limit=1)
	return rows[0] if rows else None


def find_item_by_barcode(code: str) -> str | None:
	return frappe.db.get_value("Item Barcode", {"barcode": code}, "parent")


def check_serials(line, serial_nos: list[str], stock_qty: float, allow_override) -> tuple[str | None, list]:
	"""Check serial numbers (readable numbers) for a line.

	Returns a problem message, or the reservations to change: (old serial, new serial,
	Stock Reservation Entry) for each free serial that takes the place of one reserved
	for the line's own order."""
	if len(serial_nos) > stock_qty:
		return _("Es werden nur {0} Seriennummern gebraucht.").format(stock_qty), []
	if len(set(serial_nos)) != len(serial_nos):
		return _("Eine Seriennummer ist doppelt erfasst."), []

	serials = {
		serial.serial_no: serial
		for serial in frappe.get_all(
			"Serial No",
			filters={"serial_no": ["in", serial_nos]},
			fields=["name", "serial_no", "item_code", "warehouse", "status"],
		)
	}
	reservations = get_reserved_entries(line.warehouse, line.item_code)
	reservation_by_serial = {entry.serial_no: entry for entry in reservations if entry.serial_no}
	taken_on = get_serials_on_other_drafts(line)

	unreserved = []
	for serial_no in serial_nos:
		serial = serials.get(serial_no)
		if not serial:
			return _("Seriennummer {0} gibt es nicht.").format(serial_no), []
		if serial.item_code != line.item_code:
			return _("Seriennummer {0} gehört zu Artikel {1}.").format(serial_no, serial.item_code), []
		if serial.warehouse != line.warehouse or serial.status != "Active":
			return _("Seriennummer {0} liegt nicht im Lager {1}.").format(serial_no, line.warehouse), []
		if taken_on.get(serial_no):
			return _("Seriennummer {0} ist schon auf Lieferschein {1} erfasst.").format(
				serial_no, taken_on[serial_no]
			), []
		reservation = reservation_by_serial.get(serial.name)
		if reservation and reservation.voucher_no != line.against_sales_order:
			return _("Seriennummer {0} ist für Auftrag {1} reserviert.").format(
				serial_no, reservation.voucher_no
			), []
		if not reservation:
			unreserved.append(serial.name)

	own = [entry for entry in reservations if entry.serial_no and entry.voucher_no == line.against_sales_order]
	captured = {serials[serial_no].name for serial_no in serial_nos}
	open_own = [entry for entry in own if entry.serial_no not in captured]
	slots_for_unreserved = max(int(stock_qty) - len(own), 0)
	replace_count = max(len(unreserved) - slots_for_unreserved, 0)
	if not replace_count:
		return None, []
	if not allow_override:
		reserved = ", ".join(frappe.db.get_value("Serial No", entry.serial_no, "serial_no") for entry in open_own)
		return _("Für Auftrag {0} sind reserviert: {1}. Bitte diese erfassen.").format(
			line.against_sales_order, reserved
		), []
	replacing = unreserved[len(unreserved) - replace_count :]
	return None, [(entry.serial_no, new, entry.name) for entry, new in zip(open_own, replacing, strict=False)]


def check_batch(line, batch_no: str, stock_qty: float) -> str | None:
	batch = frappe.db.get_value("Batch", batch_no, ["batch_id", "item", "disabled"], as_dict=True)
	if not batch:
		return _("Charge {0} gibt es nicht.").format(batch_no)
	if batch.item != line.item_code:
		return _("Charge {0} gehört zu Artikel {1}.").format(batch.batch_id, batch.item)
	if batch.disabled:
		return _("Charge {0} ist deaktiviert.").format(batch.batch_id)

	batches = get_batches(line, get_reserved_entries(line.warehouse, line.item_code))
	own = [found["name"] for found in batches if found["reserved_for_own"]]
	if own and batch_no not in own:
		return _("Für Auftrag {0} ist eine andere Charge reserviert.").format(line.against_sales_order)
	free = next((found["free_qty"] for found in batches if found["name"] == batch_no), 0)
	if free < stock_qty:
		return _("Von Charge {0} sind nur {1} frei.").format(batch.batch_id, free)
	return None


def replace_reserved_serial(reservation: str, old_serial: str, new_serial: str):
	"""Put a new serial number in place of a reserved one. ERPNext does not allow changing
	the serial of an existing reservation row after submit, so the row is replaced."""
	entry_doc = frappe.get_doc("Stock Reservation Entry", reservation)
	rows = []
	for entry in entry_doc.sb_entries:
		if entry.serial_no == old_serial:
			rows.append({"serial_no": new_serial, "qty": entry.qty, "warehouse": entry.warehouse})
		else:
			rows.append(entry)
	entry_doc.set("sb_entries", rows)
	entry_doc.flags.ignore_permissions = True
	entry_doc.save()


def notify_shortfall(note, line, ordered_qty: float, picked_qty: float, reason: str):
	"""ToDo for each configured recipient: the configured user and every enabled user
	with the configured role."""
	settings = frappe.get_single("Picking Settings")
	recipients = set(get_users_with_role(settings.shortfall_role)) if settings.shortfall_role else set()
	if settings.shortfall_user:
		recipients.add(settings.shortfall_user)
	if not recipients:
		return

	order = _(", Auftrag {0}").format(line.against_sales_order) if line.against_sales_order else ""
	description = _(
		"Fehlmenge beim Picking: {0} ({1}) im Lager {2}, {3} von {4} {5} gepickt. Grund: {9}. Lieferschein {6}{7}, gepickt von {8}."
	).format(
		line.item_code,
		line.item_name,
		line.warehouse,
		picked_qty,
		ordered_qty,
		line.uom,
		note.name,
		order,
		frappe.session.user,
		reason,
	)
	for user in recipients:
		frappe.get_doc(
			{
				"doctype": "ToDo",
				"allocated_to": user,
				"reference_type": "Delivery Note",
				"reference_name": note.name,
				"description": description,
				"assigned_by": frappe.session.user,
			}
		).insert(ignore_permissions=True)
		notify_assignment(frappe.session.user, user, "Delivery Note", note.name, action="ASSIGN", description=description)

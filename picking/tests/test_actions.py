from unittest.mock import patch

import frappe
from erpnext.selling.doctype.sales_order.sales_order import make_delivery_note
from erpnext.selling.doctype.sales_order.test_sales_order import make_sales_order
from erpnext.stock.doctype.delivery_note.test_delivery_note import create_delivery_note
from erpnext.stock.doctype.item.test_item import make_item
from erpnext.stock.doctype.stock_entry.stock_entry_utils import make_stock_entry
from erpnext.tests.utils import ERPNextTestSuite

from picking.actions import (
	claim_note,
	confirm_line,
	create_note_from_order,
	release_note,
	remove_line,
	reset_line,
	scan,
	submit_note,
)
from picking.api import get_line, get_note, get_worklist

WAREHOUSE = "_Test Warehouse - _TC"
PICKER = "picker1@example.com"
OTHER_PICKER = "picker2@example.com"
NO_ROLE_USER = "norole@example.com"
READ_ONLY_USER = "readonly@example.com"  # reads Delivery Notes, may not write them
OTHER_WAREHOUSE_PICKER = "picker3@example.com"  # restricted to another warehouse


class TestPickingActions(ERPNextTestSuite):
	def setUp(self):
		stock_settings = frappe.get_single("Stock Settings")
		stock_settings.enable_stock_reservation = 1
		stock_settings.auto_reserve_serial_and_batch = 1
		stock_settings.save()
		self.set_picking_settings(
			start_from="Lieferscheine",
			partial_delivery="Nur voll lieferbare",
			capture_mode="Scan oder Auswahl",
			allow_submit=0,
			allow_serial_override=0,
			shortfall_user="Administrator",
			shortfall_role=None,
			shortfall_reasons="Nicht gefunden\nBeschädigt\nFehlender Bestand",
		)
		for user in (PICKER, OTHER_PICKER):
			make_user(user, "Kommissionierer")
		make_user(NO_ROLE_USER)
		make_user(READ_ONLY_USER, "Accounts User")
		make_user(OTHER_WAREHOUSE_PICKER, "Kommissionierer")
		if not frappe.db.exists("User Permission", {"user": OTHER_WAREHOUSE_PICKER, "allow": "Warehouse"}):
			frappe.get_doc(
				{
					"doctype": "User Permission",
					"user": OTHER_WAREHOUSE_PICKER,
					"allow": "Warehouse",
					"for_value": "Stores - _TC",
				}
			).insert()

	def set_picking_settings(self, **values):
		settings = frappe.get_single("Picking Settings")
		settings.update(values)
		settings.save()

	def make_stock_item(self, item_code, **properties):
		return make_item(item_code, {"is_stock_item": 1, "valuation_rate": 10, **properties}).name

	def receive(self, item_code, qty):
		make_stock_entry(item_code=item_code, qty=qty, to_warehouse=WAREHOUSE, rate=10)

	def draft_note(self, item_code, qty):
		return create_delivery_note(item_code=item_code, qty=qty, warehouse=WAREHOUSE, do_not_submit=1)

	def note_from_order(self, order):
		note = make_delivery_note(order.name)
		note.insert()
		return note

	def serial_item(self, name, qty):
		item_code = self.make_stock_item(name, has_serial_no=1, serial_no_series=f"{name}-.#####")
		self.receive(item_code, qty)
		return item_code

	def serial_names(self, item_code):
		return frappe.get_all("Serial No", filters={"item_code": item_code}, pluck="name", order_by="name")

	def serial_number(self, name):
		return frappe.db.get_value("Serial No", name, "serial_no")

	def reserved_serials(self, order):
		reservation = frappe.get_doc(
			"Stock Reservation Entry", {"voucher_no": order.name, "docstatus": 1}
		)
		return [entry.serial_no for entry in reservation.sb_entries]

	def shortfall_todos(self, note):
		return frappe.get_all(
			"ToDo",
			filters={"reference_type": "Delivery Note", "reference_name": note.name, "status": "Open"},
			pluck="allocated_to",
		)

	# --- confirm_line ---------------------------------------------------------

	def test_confirm_marks_line_as_picked_by_the_user(self):
		item_code = self.make_stock_item("_Test Picking Confirm")
		self.receive(item_code, 5)
		note = self.draft_note(item_code, 2)

		with self.set_user(PICKER):
			confirm_line(note.name, note.items[0].name, qty=2)

		line = frappe.get_doc("Delivery Note Item", note.items[0].name)
		self.assertEqual((line.has_item_scanned, line.picked_by, line.qty), (1, PICKER, 2))

	def test_shortfall_cuts_the_line_and_creates_a_todo(self):
		item_code = self.make_stock_item("_Test Picking Shortfall")
		self.receive(item_code, 5)
		note = self.draft_note(item_code, 4)

		with self.set_user(PICKER):
			self.assertRaises(frappe.ValidationError, confirm_line, note.name, note.items[0].name, qty=3)
			self.assertRaises(
				frappe.ValidationError,
				confirm_line,
				note.name,
				note.items[0].name,
				qty=3,
				shortfall_reason="Hat der Hund gefressen",
			)
			confirm_line(note.name, note.items[0].name, qty=3, shortfall_reason="Beschädigt")

		line = frappe.db.get_value("Delivery Note Item", note.items[0].name, ["qty", "shortfall_reason"], as_dict=True)
		self.assertEqual((line.qty, line.shortfall_reason), (3, "Beschädigt"))
		self.assertEqual(self.shortfall_todos(note), ["Administrator"])
		description = frappe.db.get_value("ToDo", {"reference_name": note.name}, "description")
		self.assertIn("Beschädigt", description)

	def test_scan_only_rejects_a_line_without_scan(self):
		self.set_picking_settings(capture_mode="Nur Scan")
		item_code = self.make_stock_item("_Test Picking Scan Only")
		self.receive(item_code, 5)
		note = self.draft_note(item_code, 1)
		row = note.items[0].name

		with self.set_user(PICKER):
			self.assertRaises(frappe.ValidationError, confirm_line, note.name, row, qty=1)
			scan(note.name, row, item_code)
			confirm_line(note.name, row, qty=1)

		self.assertEqual(frappe.db.get_value("Delivery Note Item", row, "has_item_scanned"), 1)

	def test_scan_rejects_another_item(self):
		item_code = self.make_stock_item("_Test Picking Scan Item")
		other_item = self.make_stock_item("_Test Picking Scan Other")
		self.receive(item_code, 5)
		note = self.draft_note(item_code, 1)

		with self.set_user(PICKER):
			result = scan(note.name, note.items[0].name, other_item)

		self.assertFalse(result["accepted"])

	def test_serial_on_another_draft_is_rejected(self):
		item_code = self.serial_item("_TPAOD", 2)
		serial = self.serial_names(item_code)[0]
		first = self.draft_note(item_code, 1)
		second = self.draft_note(item_code, 1)

		with self.set_user(PICKER):
			confirm_line(first.name, first.items[0].name, qty=1, serial_nos=[self.serial_number(serial)])
			self.assertRaises(
				frappe.ValidationError,
				confirm_line,
				second.name,
				second.items[0].name,
				qty=1,
				serial_nos=[self.serial_number(serial)],
			)

	def test_serial_reserved_for_another_order_is_rejected(self):
		item_code = self.serial_item("_TPARO", 2)
		order = make_sales_order(item_code=item_code, qty=1, warehouse=WAREHOUSE)
		order.create_stock_reservation_entries()
		reserved = self.reserved_serials(order)[0]
		note = self.draft_note(item_code, 1)

		with self.set_user(PICKER):
			self.assertRaises(
				frappe.ValidationError,
				confirm_line,
				note.name,
				note.items[0].name,
				qty=1,
				serial_nos=[self.serial_number(reserved)],
			)

	def test_free_serial_replaces_own_reservation_only_when_allowed(self):
		item_code = self.serial_item("_TPAOV", 2)
		order = make_sales_order(item_code=item_code, qty=1, warehouse=WAREHOUSE)
		order.create_stock_reservation_entries()
		reserved = self.reserved_serials(order)[0]
		free = next(name for name in self.serial_names(item_code) if name != reserved)
		note = self.note_from_order(order)
		row = note.items[0].name

		with self.set_user(PICKER):
			self.assertRaises(
				frappe.ValidationError, confirm_line, note.name, row, qty=1, serial_nos=[self.serial_number(free)]
			)
		self.set_picking_settings(allow_serial_override=1)
		with self.set_user(PICKER):
			confirm_line(note.name, row, qty=1, serial_nos=[self.serial_number(free)])

		self.assertEqual(self.reserved_serials(order), [free])

	def test_failed_save_keeps_the_reservation(self):
		self.set_picking_settings(allow_serial_override=1)
		item_code = self.serial_item("_TPARB", 2)
		order = make_sales_order(item_code=item_code, qty=1, warehouse=WAREHOUSE)
		order.create_stock_reservation_entries()
		reserved = self.reserved_serials(order)[0]
		free = next(name for name in self.serial_names(item_code) if name != reserved)
		note = self.note_from_order(order)

		with (
			self.set_user(PICKER),
			patch(
				"erpnext.stock.doctype.delivery_note.delivery_note.DeliveryNote.validate",
				side_effect=frappe.ValidationError("save failed"),
			),
		):
			self.assertRaises(
				frappe.ValidationError,
				confirm_line,
				note.name,
				note.items[0].name,
				qty=1,
				serial_nos=[self.serial_number(free)],
			)

		self.assertEqual(self.reserved_serials(order), [reserved])

	def test_batch_with_too_little_free_stock_is_rejected(self):
		item_code = self.make_stock_item(
			"_Test Picking Batch Free", has_batch_no=1, create_new_batch=1, batch_number_series="_TPBF-.#####"
		)
		self.receive(item_code, 5)
		order = make_sales_order(item_code=item_code, qty=4, warehouse=WAREHOUSE)
		order.create_stock_reservation_entries()
		note = self.draft_note(item_code, 2)
		batch = get_line(note.name, note.items[0].name)["batches"][0]["name"]

		with self.set_user(PICKER):
			self.assertRaises(
				frappe.ValidationError, confirm_line, note.name, note.items[0].name, qty=2, batch_no=batch
			)

	# --- remove_line and reset_line -------------------------------------------

	def test_remove_line_drops_the_row_and_creates_a_todo(self):
		item_code = self.make_stock_item("_Test Picking Remove")
		other_item = self.make_stock_item("_Test Picking Remove Other")
		self.receive(item_code, 5)
		note = create_delivery_note(
			item_code=item_code, qty=1, warehouse=WAREHOUSE, do_not_save=1
		)
		note.append("items", {**note.items[0].as_dict(), "name": None, "item_code": other_item})
		note.insert()
		row = note.items[1].name

		with self.set_user(PICKER):
			self.assertRaises(frappe.ValidationError, remove_line, note.name, row)
			remove_line(note.name, row, shortfall_reason="Nicht gefunden")

		self.assertFalse(frappe.db.exists("Delivery Note Item", row))
		self.assertEqual(self.shortfall_todos(note), ["Administrator"])

	def test_reset_line_restores_the_open_order_qty(self):
		item_code = self.make_stock_item("_Test Picking Reset")
		self.receive(item_code, 5)
		order = make_sales_order(item_code=item_code, qty=4, warehouse=WAREHOUSE)
		note = self.note_from_order(order)
		row = note.items[0].name

		with self.set_user(PICKER):
			confirm_line(note.name, row, qty=3, shortfall_reason="Fehlender Bestand")
			reset_line(note.name, row)

		line = frappe.get_doc("Delivery Note Item", row)
		self.assertEqual((line.has_item_scanned, line.picked_by, line.qty), (0, None, 4))
		self.assertFalse(line.shortfall_reason)

	# --- claims ---------------------------------------------------------------

	def test_claim_take_over_and_release(self):
		item_code = self.make_stock_item("_Test Picking Claim")
		self.receive(item_code, 5)
		note = self.draft_note(item_code, 1)

		with self.set_user(PICKER):
			self.assertTrue(claim_note(note.name)["claimed"])
		with self.set_user(OTHER_PICKER):
			self.assertFalse(claim_note(note.name)["claimed"])
			self.assertRaises(frappe.ValidationError, confirm_line, note.name, note.items[0].name, qty=1)
			self.assertTrue(claim_note(note.name, take_over=1)["claimed"])
			release_note(note.name)

		self.assertIsNone(frappe.db.get_value("Delivery Note", note.name, "picking_user"))

	def test_note_is_claimed_by_the_first_pick_not_by_opening(self):
		item_code = self.make_stock_item("_Test Picking Claim On Pick")
		self.receive(item_code, 5)
		note = self.draft_note(item_code, 1)

		with self.set_user(PICKER):
			self.assertIsNone(get_note(note.name)["claim"]["picking_user"])
			confirm_line(note.name, note.items[0].name, qty=1)
			self.assertTrue(get_note(note.name)["claim"]["claimed_by_me"])
		with self.set_user(OTHER_PICKER):
			claim = get_note(note.name)["claim"]
		self.assertEqual((claim["picking_user"], claim["claimed_by_me"]), (PICKER, False))

	def test_claim_does_not_change_modified(self):
		item_code = self.make_stock_item("_Test Picking Claim Modified")
		self.receive(item_code, 5)
		note = self.draft_note(item_code, 1)
		modified = frappe.db.get_value("Delivery Note", note.name, "modified")

		with self.set_user(PICKER):
			claim_note(note.name)
			release_note(note.name)

		self.assertEqual(frappe.db.get_value("Delivery Note", note.name, "modified"), modified)

	def test_release_if_unpicked_keeps_a_note_the_user_picked_on(self):
		item_code = self.make_stock_item("_Test Picking Release Unpicked")
		self.receive(item_code, 5)
		looked_at = self.draft_note(item_code, 1)
		worked_on = self.draft_note(item_code, 1)

		with self.set_user(PICKER):
			claim_note(looked_at.name)
			release_note(looked_at.name, only_if_unpicked=1)
			confirm_line(worked_on.name, worked_on.items[0].name, qty=1)
			release_note(worked_on.name, only_if_unpicked=1)

		self.assertIsNone(frappe.db.get_value("Delivery Note", looked_at.name, "picking_user"))
		self.assertEqual(frappe.db.get_value("Delivery Note", worked_on.name, "picking_user"), PICKER)

	def test_picker_and_time_are_shown_for_picked_lines(self):
		item_code = self.make_stock_item("_Test Picking Shown")
		self.receive(item_code, 5)
		note = self.draft_note(item_code, 1)

		with self.set_user(PICKER):
			confirm_line(note.name, note.items[0].name, qty=1)
			release_note(note.name)
			line = get_note(note.name)["lines"][0]
			row = next(row for row in get_worklist(WAREHOUSE)["rows"] if row["name"] == note.name)

		self.assertEqual(line["picked_by_name"], "picker1")
		self.assertTrue(line["picked_at"])
		self.assertEqual((row["status"], row["picked_by_names"]), ("ready", ["picker1"]))

	# --- orders and submit ----------------------------------------------------

	def test_note_from_order_is_cut_to_free_stock_and_claimed(self):
		self.set_picking_settings(start_from="Aufträge", partial_delivery="Verfügbare Menge liefern")
		item_code = self.make_stock_item("_Test Picking From Order")
		self.receive(item_code, 2)
		order = make_sales_order(item_code=item_code, qty=5, warehouse=WAREHOUSE)

		with self.set_user(PICKER):
			name = create_note_from_order(order.name, WAREHOUSE)

		note = frappe.get_doc("Delivery Note", name)
		self.assertEqual((note.items[0].qty, note.picking_user), (2, PICKER))

	def test_second_note_from_the_same_order_returns_the_first(self):
		self.set_picking_settings(start_from="Aufträge")
		item_code = self.make_stock_item("_Test Picking Order Twice")
		self.receive(item_code, 5)
		order = make_sales_order(item_code=item_code, qty=2, warehouse=WAREHOUSE)

		with self.set_user(PICKER):
			first = create_note_from_order(order.name, WAREHOUSE)
		with self.set_user(OTHER_PICKER):
			second = create_note_from_order(order.name, WAREHOUSE)

		self.assertEqual(first, second)

	def test_partial_note_keeps_whole_number_units(self):
		self.set_picking_settings(start_from="Aufträge", partial_delivery="Verfügbare Menge liefern")
		if not frappe.db.exists("UOM", "_Test Picking Karton"):
			frappe.get_doc({"doctype": "UOM", "uom_name": "_Test Picking Karton", "must_be_whole_number": 1}).insert()
		item_code = self.make_stock_item(
			"_Test Picking Karton Item",
			stock_uom="Nos",
			uoms=[{"uom": "Nos", "conversion_factor": 1}, {"uom": "_Test Picking Karton", "conversion_factor": 6}],
		)
		self.receive(item_code, 7)
		order = make_sales_order(
			item_list=[
				{
					"item_code": item_code,
					"qty": 2,
					"uom": "_Test Picking Karton",
					"conversion_factor": 6,
					"rate": 100,
					"warehouse": WAREHOUSE,
				}
			],
		)

		with self.set_user(PICKER):
			name = create_note_from_order(order.name, WAREHOUSE)

		line = frappe.get_doc("Delivery Note", name).items[0]
		self.assertEqual((line.qty, line.stock_qty), (1, 6))

	def test_service_line_needs_no_pick_before_submit(self):
		self.set_picking_settings(allow_submit=1)
		item_code = self.make_stock_item("_Test Picking Submit With Service")
		service = make_item("_Test Picking Submit Service", {"is_stock_item": 0}).name
		self.receive(item_code, 5)
		note = self.draft_note(item_code, 1)
		note.append("items", {"item_code": service, "qty": 1, "rate": 10})
		note.save()

		with self.set_user(PICKER):
			lines = get_note(note.name)["lines"]
			confirm_line(note.name, note.items[0].name, qty=1)
			submit_note(note.name)

		self.assertEqual([line["needs_pick"] for line in lines], [1, 0])
		self.assertEqual(frappe.db.get_value("Delivery Note", note.name, "docstatus"), 1)

	def test_submit_needs_setting_and_clears_the_claim(self):
		item_code = self.make_stock_item("_Test Picking Submit")
		self.receive(item_code, 5)
		note = self.draft_note(item_code, 1)

		with self.set_user(PICKER):
			confirm_line(note.name, note.items[0].name, qty=1)
			self.assertRaises(frappe.ValidationError, submit_note, note.name)
		self.set_picking_settings(allow_submit=1)
		with self.set_user(PICKER):
			submit_note(note.name)

		self.assertEqual(
			frappe.db.get_value("Delivery Note", note.name, ["docstatus", "picking_user"]), (1, None)
		)

	# --- rights ---------------------------------------------------------------

	def test_picker_role_reads_note_line_and_worklist(self):
		item_code = self.make_stock_item(
			"_Test Picking Role Batch", has_batch_no=1, create_new_batch=1, batch_number_series="_TPRB-.#####"
		)
		self.receive(item_code, 5)
		note = self.draft_note(item_code, 2)

		with self.set_user(PICKER):
			worklist = get_worklist(WAREHOUSE)
			lines = get_note(note.name)["lines"]
			batches = get_line(note.name, note.items[0].name)["batches"]

		self.assertIn(note.name, [row["name"] for row in worklist["rows"]])
		self.assertEqual([(line["item_code"], line["has_batch_no"]) for line in lines], [(item_code, 1)])
		self.assertEqual([batch["free_qty"] for batch in batches], [5])

	def test_user_without_picker_role_is_rejected(self):
		item_code = self.make_stock_item("_Test Picking No Role")
		self.receive(item_code, 5)
		note = self.draft_note(item_code, 1)

		with self.set_user(NO_ROLE_USER):
			self.assertRaises(frappe.PermissionError, get_worklist, WAREHOUSE)
			self.assertRaises(frappe.PermissionError, claim_note, note.name)

	def test_user_who_only_reads_notes_cannot_pick(self):
		item_code = self.make_stock_item("_Test Picking Read Only")
		self.receive(item_code, 5)
		note = self.draft_note(item_code, 1)
		order = make_sales_order(item_code=item_code, qty=1, warehouse=WAREHOUSE)

		with self.set_user(READ_ONLY_USER):
			self.assertRaises(frappe.PermissionError, claim_note, note.name)
			self.assertRaises(frappe.PermissionError, confirm_line, note.name, note.items[0].name, qty=1)
			self.assertRaises(frappe.PermissionError, create_note_from_order, order.name, WAREHOUSE)

	def test_picker_cannot_use_a_warehouse_outside_their_permissions(self):
		item_code = self.make_stock_item("_Test Picking Other Warehouse")
		self.receive(item_code, 5)
		order = make_sales_order(item_code=item_code, qty=1, warehouse=WAREHOUSE)

		with self.set_user(OTHER_WAREHOUSE_PICKER):
			self.assertRaises(frappe.PermissionError, get_worklist, WAREHOUSE)
			self.assertRaises(frappe.PermissionError, create_note_from_order, order.name, WAREHOUSE)


def make_user(email, role=None):
	if frappe.db.exists("User", email):
		return
	user = frappe.get_doc(
		{"doctype": "User", "email": email, "first_name": email.split("@")[0], "send_welcome_email": 0}
	)
	user.insert()
	if role:
		user.add_roles(role)

import frappe
from erpnext.selling.doctype.sales_order.sales_order import make_delivery_note
from erpnext.selling.doctype.sales_order.test_sales_order import make_sales_order
from erpnext.stock.doctype.delivery_note.test_delivery_note import create_delivery_note
from erpnext.stock.doctype.item.test_item import make_item
from erpnext.stock.doctype.stock_entry.stock_entry_utils import make_stock_entry
from erpnext.tests.utils import ERPNextTestSuite
from frappe.utils import add_days, nowdate

from picking.api import get_line, get_worklist

WAREHOUSE = "_Test Warehouse - _TC"


class TestPickingApi(ERPNextTestSuite):
	def setUp(self):
		stock_settings = frappe.get_single("Stock Settings")
		stock_settings.enable_stock_reservation = 1
		stock_settings.auto_reserve_serial_and_batch = 1
		stock_settings.save()
		self.set_picking_settings(start_from="Delivery Notes", partial_delivery="Fully deliverable only")

	def set_picking_settings(self, **values):
		settings = frappe.get_single("Picking Settings")
		settings.update(values)
		settings.save()

	def make_stock_item(self, item_code, **properties):
		return make_item(item_code, {"is_stock_item": 1, "valuation_rate": 10, **properties}).name

	def receive(self, item_code, qty):
		make_stock_entry(item_code=item_code, qty=qty, to_warehouse=WAREHOUSE, rate=10)

	def reserved_order(self, item_code, qty):
		order = make_sales_order(item_code=item_code, qty=qty, warehouse=WAREHOUSE)
		order.create_stock_reservation_entries()
		return order

	def worklist_row(self, name):
		return next(row for row in get_worklist(WAREHOUSE)["rows"] if row["name"] == name)

	def test_earlier_draft_gets_the_stock_first(self):
		item_code = self.make_stock_item("_Test Picking Plain")
		self.receive(item_code, 5)
		earlier = create_delivery_note(
			item_code=item_code, qty=4, warehouse=WAREHOUSE, posting_date=add_days(nowdate(), -1), do_not_submit=1
		)
		later = create_delivery_note(item_code=item_code, qty=3, warehouse=WAREHOUSE, do_not_submit=1)

		self.assertEqual(self.worklist_row(earlier.name)["status"], "deliverable")
		self.assertEqual(self.worklist_row(later.name)["status"], "blocked")

	def test_stock_reserved_for_an_order_is_not_free(self):
		item_code = self.make_stock_item("_Test Picking Reserved")
		self.receive(item_code, 5)
		self.reserved_order(item_code, 4)
		note = create_delivery_note(item_code=item_code, qty=2, warehouse=WAREHOUSE, do_not_submit=1)

		self.assertEqual(self.worklist_row(note.name)["status"], "blocked")

	def test_service_line_does_not_block_an_order(self):
		self.set_picking_settings(start_from="Sales Orders")
		item_code = self.make_stock_item("_Test Picking With Service")
		service = make_item("_Test Picking Service", {"is_stock_item": 0}).name
		self.receive(item_code, 5)
		order = make_sales_order(
			item_list=[
				{"item_code": item_code, "qty": 2, "rate": 100, "warehouse": WAREHOUSE},
				{"item_code": service, "qty": 1, "rate": 10, "warehouse": WAREHOUSE},
			],
		)

		row = self.worklist_row(order.name)
		self.assertEqual((row["status"], row["line_count"], row["pickable_count"]), ("deliverable", 1, 1))

	def test_note_of_an_order_on_hold_is_blocked_and_frees_its_stock(self):
		item_code = self.make_stock_item("_Test Picking On Hold")
		self.receive(item_code, 2)
		order = make_sales_order(item_code=item_code, qty=2, warehouse=WAREHOUSE)
		held = make_delivery_note(order.name)
		held.posting_date = add_days(nowdate(), -1)
		held.set_posting_time = 1
		held.insert()
		frappe.db.set_value("Sales Order", order.name, "status", "On Hold")
		later = create_delivery_note(item_code=item_code, qty=2, warehouse=WAREHOUSE, do_not_submit=1)

		self.assertEqual(self.worklist_row(held.name)["status"], "on_hold")
		self.assertEqual(self.worklist_row(later.name)["status"], "deliverable")

	def test_return_note_is_not_in_the_worklist(self):
		item_code = self.make_stock_item("_Test Picking Return")
		self.receive(item_code, 5)
		note = create_delivery_note(item_code=item_code, qty=-1, warehouse=WAREHOUSE, is_return=1, do_not_submit=1)

		names = [row["name"] for row in get_worklist(WAREHOUSE)["rows"]]
		self.assertNotIn(note.name, names)

	def test_note_from_an_order_uses_the_orders_reservation(self):
		item_code = self.make_stock_item("_Test Picking Own Reservation")
		self.receive(item_code, 5)
		order = self.reserved_order(item_code, 4)
		note = make_delivery_note(order.name)
		note.insert()

		self.assertEqual(self.worklist_row(note.name)["status"], "deliverable")

	def test_note_with_all_lines_picked_is_ready(self):
		item_code = self.make_stock_item("_Test Picking Ready")
		self.receive(item_code, 5)
		note = create_delivery_note(item_code=item_code, qty=2, warehouse=WAREHOUSE, do_not_submit=1)
		note.items[0].has_item_scanned = 1
		note.save()

		row = self.worklist_row(note.name)
		self.assertEqual(row["status"], "ready")
		self.assertEqual((row["picked_count"], row["line_count"]), (1, 1))

	def test_claimed_note_is_in_progress_with_the_picker(self):
		item_code = self.make_stock_item("_Test Picking Claimed")
		self.receive(item_code, 5)
		note = create_delivery_note(item_code=item_code, qty=2, warehouse=WAREHOUSE, do_not_submit=1)
		note.db_set("picking_user", "Administrator")

		row = self.worklist_row(note.name)
		self.assertEqual((row["status"], row["picking_user"]), ("in_progress", "Administrator"))

	def test_order_with_part_of_the_stock_is_partial(self):
		self.set_picking_settings(start_from="Sales Orders")
		item_code = self.make_stock_item("_Test Picking Partial")
		self.receive(item_code, 2)
		order = make_sales_order(item_code=item_code, qty=5, warehouse=WAREHOUSE)

		self.assertEqual(self.worklist_row(order.name)["status"], "partial")

	def test_order_counts_only_lines_with_free_stock_as_pickable(self):
		self.set_picking_settings(start_from="Sales Orders")
		in_stock = self.make_stock_item("_Test Picking Count In Stock")
		out_of_stock = self.make_stock_item("_Test Picking Count Out Of Stock")
		self.receive(in_stock, 2)
		order = make_sales_order(
			item_list=[
				{"item_code": in_stock, "qty": 5, "rate": 100, "warehouse": WAREHOUSE},
				{"item_code": out_of_stock, "qty": 1, "rate": 100, "warehouse": WAREHOUSE},
			],
		)

		row = self.worklist_row(order.name)
		self.assertEqual((row["pickable_count"], row["line_count"]), (1, 2))

	def test_order_with_a_draft_note_is_in_progress(self):
		self.set_picking_settings(start_from="Sales Orders")
		item_code = self.make_stock_item("_Test Picking In Progress")
		self.receive(item_code, 5)
		order = self.reserved_order(item_code, 2)
		note = make_delivery_note(order.name)
		note.insert()

		row = self.worklist_row(order.name)
		self.assertEqual(row["status"], "in_progress")
		self.assertEqual(row["draft_note"], note.name)

	def test_line_marks_serial_reserved_for_another_order(self):
		item_code = self.make_stock_item(
			"_Test Picking Serial", has_serial_no=1, serial_no_series="_TPS-.#####"
		)
		self.receive(item_code, 3)
		order = self.reserved_order(item_code, 1)
		note = create_delivery_note(item_code=item_code, qty=1, warehouse=WAREHOUSE, do_not_submit=1)

		line = get_line(note.name, note.items[0].name)

		reserved = [serial for serial in line["serials"] if serial["reserved_for"]]
		self.assertEqual(len(line["serials"]), 3)
		self.assertEqual([serial["reserved_for"] for serial in reserved], [order.name])

	def test_unpicked_line_starts_without_serials(self):
		item_code = self.make_stock_item(
			"_Test Picking Serial Prefill", has_serial_no=1, serial_no_series="_TPSP-.#####"
		)
		self.receive(item_code, 3)
		order = self.reserved_order(item_code, 1)
		note = make_delivery_note(order.name)
		note.items[0].serial_no = frappe.get_all("Serial No", {"item_code": item_code}, pluck="serial_no")[0]
		note.insert()

		self.assertEqual(get_line(note.name, note.items[0].name)["serial_nos"], [])

		note.items[0].has_item_scanned = 1
		note.save()
		self.assertEqual(len(get_line(note.name, note.items[0].name)["serial_nos"]), 1)

	def test_line_shows_batch_qty_free_of_other_orders(self):
		item_code = self.make_stock_item(
			"_Test Picking Batch", has_batch_no=1, create_new_batch=1, batch_number_series="_TPB-.#####"
		)
		self.receive(item_code, 10)
		self.reserved_order(item_code, 4)
		note = create_delivery_note(item_code=item_code, qty=1, warehouse=WAREHOUSE, do_not_submit=1)

		line = get_line(note.name, note.items[0].name)

		self.assertEqual([(batch["qty"], batch["free_qty"]) for batch in line["batches"]], [(10, 6)])

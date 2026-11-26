import frappe
from frappe.custom.doctype.custom_field.custom_field import create_custom_fields
from frappe.permissions import add_permission

PICKER_ROLE = "Kommissionierer"
# Pickers read these directly (list and document data sources). ERPNext also checks read
# access on Item while saving a Delivery Note or a Stock Reservation Entry. Everything else
# pickers do goes through picking.api and picking.actions.
PICKER_READS = ["Delivery Note", "Sales Order", "Warehouse", "Item"]

CUSTOM_FIELDS = {
	"Delivery Note": [
		{
			"fieldname": "picking_user",
			"label": "Picking User",
			"fieldtype": "Link",
			"options": "User",
			"insert_after": "set_warehouse",
			"read_only": 1,
			"no_copy": 1,
		},
		{
			"fieldname": "picking_started_at",
			"label": "Picking Started At",
			"fieldtype": "Datetime",
			"insert_after": "picking_user",
			"read_only": 1,
			"no_copy": 1,
		},
	],
	"Delivery Note Item": [
		{
			"fieldname": "picked_by",
			"label": "Picked By",
			"fieldtype": "Link",
			"options": "User",
			"insert_after": "has_item_scanned",
			"read_only": 1,
			"no_copy": 1,
		},
		{
			"fieldname": "scanned_at",
			"label": "Scanned At",
			"fieldtype": "Datetime",
			"insert_after": "picked_by",
			"read_only": 1,
			"no_copy": 1,
		},
		{
			"fieldname": "picked_at",
			"label": "Picked At",
			"fieldtype": "Datetime",
			"insert_after": "scanned_at",
			"read_only": 1,
			"no_copy": 1,
		},
		{
			"fieldname": "shortfall_reason",
			"label": "Shortfall Reason",
			"fieldtype": "Data",
			"insert_after": "picked_at",
			"read_only": 1,
			"no_copy": 1,
		},
	],
}


def after_install():
	create_custom_fields(CUSTOM_FIELDS)
	create_picker_role()


def create_picker_role():
	if not frappe.db.exists("Role", PICKER_ROLE):
		frappe.get_doc({"doctype": "Role", "role_name": PICKER_ROLE}).insert(ignore_permissions=True)
	for doctype in PICKER_READS:
		if not frappe.db.exists("Custom DocPerm", {"parent": doctype, "role": PICKER_ROLE}):
			add_permission(doctype, PICKER_ROLE, ptype="read")

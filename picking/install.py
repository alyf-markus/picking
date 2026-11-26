from frappe.custom.doctype.custom_field.custom_field import create_custom_fields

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
	],
}


def after_install():
	create_custom_fields(CUSTOM_FIELDS)

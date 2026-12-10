import frappe

from picking.install import PICKER_ROLE

OLD_PICKER_ROLE = "Kommissionierer"

# Picking Settings stored German values until the app switched to English source strings.
OLD_SETTING_VALUES = {
	"start_from": {"Lieferscheine": "Delivery Notes", "Aufträge": "Sales Orders"},
	"partial_delivery": {
		"Nur voll lieferbare": "Fully deliverable only",
		"Verfügbare Menge liefern": "Deliver available quantity",
	},
	"capture_mode": {"Scan oder Auswahl": "Scan or select", "Nur Scan": "Scan only"},
}


def execute():
	for fieldname, values in OLD_SETTING_VALUES.items():
		value = frappe.db.get_single_value("Picking Settings", fieldname)
		if value in values:
			frappe.db.set_single_value("Picking Settings", fieldname, values[value])

	if frappe.db.exists("Role", OLD_PICKER_ROLE) and not frappe.db.exists("Role", PICKER_ROLE):
		frappe.rename_doc("Role", OLD_PICKER_ROLE, PICKER_ROLE, force=True)

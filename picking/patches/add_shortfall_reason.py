import frappe
from frappe.custom.doctype.custom_field.custom_field import create_custom_fields

from picking.install import CUSTOM_FIELDS


def execute():
	create_custom_fields(CUSTOM_FIELDS)
	settings = frappe.get_single("Picking Settings")
	if not settings.shortfall_reasons:
		settings.shortfall_reasons = "Nicht gefunden\nBeschädigt\nFehlender Bestand"
		settings.save()

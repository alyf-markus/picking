# Copyright (c) 2026, alyf-markus and contributors
# For license information, please see license.txt

# import frappe
from frappe.model.document import Document


class PickingSettings(Document):
	# begin: auto-generated types
	# This code is auto-generated. Do not modify anything in this block.

	from typing import TYPE_CHECKING

	if TYPE_CHECKING:
		from frappe.types import DF

		allow_serial_override: DF.Check
		allow_submit: DF.Check
		capture_mode: DF.Literal["Scan oder Auswahl", "Nur Scan"]
		partial_delivery: DF.Literal["Nur voll lieferbare", "Verf\u00fcgbare Menge liefern"]
		shortfall_reasons: DF.SmallText
		shortfall_role: DF.Link | None
		shortfall_user: DF.Link | None
		start_from: DF.Literal["Lieferscheine", "Auftr\u00e4ge"]
	# end: auto-generated types

	_DOCTYPE_NAME = "Picking Settings"

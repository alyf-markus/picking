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
		capture_mode: DF.Literal["Scan or select", "Scan only"]
		partial_delivery: DF.Literal["Fully deliverable only", "Deliver available quantity"]
		shortfall_reasons: DF.SmallText
		shortfall_role: DF.Link | None
		shortfall_user: DF.Link | None
		start_from: DF.Literal["Delivery Notes", "Sales Orders"]
	# end: auto-generated types

	_DOCTYPE_NAME = "Picking Settings"

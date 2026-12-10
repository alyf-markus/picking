import io
import json

from frappe.gettext.extractors.javascript import extract as extract_javascript


def extract(fileobj, keywords, comment_tags, options):
	"""Extract `__("...")` calls from the bindings of a Studio page JSON file. Used by babel
	through babel_extractors.csv; the page scripts are extracted like any other JavaScript."""
	bindings = [text for text in get_strings(json.load(fileobj)) if "__(" in text]
	code = io.BytesIO("\n".join(bindings).encode())
	yield from extract_javascript(code, keywords, comment_tags, options)


def get_strings(value):
	if isinstance(value, str):
		yield value
	elif isinstance(value, list):
		for item in value:
			yield from get_strings(item)
	elif isinstance(value, dict):
		for item in value.values():
			yield from get_strings(item)

import { reactive } from "vue"
import { call } from "frappe-ui"

// Translations of this app for the user's language, loaded once from the server. `__` works like
// Frappe's: English source text with `{0}` placeholders. Bindings re-render when the translations arrive.
const state = reactive({ lang: "en", messages: {} })
let loading = null

export function loadTranslations() {
	loading ||= call("picking.api.get_translations")
		.then((result) => Object.assign(state, result))
		.catch(() => {}) // without translations the English source texts are shown
	return loading
}

export function __(message, replace = []) {
	const text = state.messages[message] || message
	return text.replace(/\{(\d+)\}/g, (match, index) => replace[index] ?? match)
}

// The user's language, for formatting dates.
export function userLocale() {
	return state.lang
}

import { ref, computed, watch } from "vue"
import { toast } from "frappe-ui"
import { returnTo } from "@app/lib/picking.js"
import { __, loadTranslations } from "@app/lib/i18n.js"

// Data source of this page: settings (the Picking Settings document).
// The form edits local refs because v-model bindings point to script state, not to data sources.
export default function setup({ router, settings }) {
	loadTranslations()
	const startFrom = ref("Delivery Notes")
	const partialDelivery = ref("Fully deliverable only")
	const captureMode = ref("Scan or select")
	const allowSubmit = ref(false)
	const allowSerialOverride = ref(false)
	const shortfallUser = ref(null)
	const shortfallRole = ref(null)
	const shortfallReasons = ref("")

	watch(
		() => settings.doc,
		(doc) => {
			if (!doc) return
			startFrom.value = doc.start_from
			partialDelivery.value = doc.partial_delivery
			captureMode.value = doc.capture_mode
			allowSubmit.value = Boolean(doc.allow_submit)
			allowSerialOverride.value = Boolean(doc.allow_serial_override)
			shortfallUser.value = doc.shortfall_user
			shortfallRole.value = doc.shortfall_role
			shortfallReasons.value = doc.shortfall_reasons
		},
		{ immediate: true },
	)

	const loaded = computed(() => Boolean(settings.doc))
	const saving = computed(() => Boolean(settings.setValue?.loading))

	// The stored values are the English options of Picking Settings; the labels are translated.
	const startOptions = computed(() => [
		{ label: __("Delivery Notes"), value: "Delivery Notes" },
		{ label: __("Sales Orders"), value: "Sales Orders" },
	])
	const partialOptions = computed(() => [
		{ label: __("Fully deliverable only"), value: "Fully deliverable only" },
		{ label: __("Deliver available quantity"), value: "Deliver available quantity" },
	])
	const captureOptions = computed(() => [
		{ label: __("Scan or select"), value: "Scan or select" },
		{ label: __("Scan only"), value: "Scan only" },
	])

	async function save() {
		try {
			await settings.setValue.submit({
				start_from: startFrom.value,
				partial_delivery: partialDelivery.value,
				capture_mode: captureMode.value,
				allow_submit: allowSubmit.value ? 1 : 0,
				allow_serial_override: allowSerialOverride.value ? 1 : 0,
				shortfall_user: shortfallUser.value || null,
				shortfall_role: shortfallRole.value || null,
				shortfall_reasons: shortfallReasons.value,
			})
			toast.success(__("Settings saved"))
		} catch (error) {
			toast.error(error.messages?.join(" ") || error.message)
		}
	}

	function backToList() {
		returnTo(router, { name: "Picking" })
	}

	return {
		__,
		loaded,
		saving,
		startFrom,
		partialDelivery,
		captureMode,
		allowSubmit,
		allowSerialOverride,
		shortfallUser,
		shortfallRole,
		shortfallReasons,
		startOptions,
		partialOptions,
		captureOptions,
		save,
		backToList,
	}
}
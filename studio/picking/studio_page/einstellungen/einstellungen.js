import { ref, computed, watch } from "vue"
import { toast } from "frappe-ui"
import { returnTo } from "@app/lib/picking.js"

// Data source of this page: settings (the Picking Settings document).
// The form edits local refs because v-model bindings point to script state, not to data sources.
export default function setup({ router, settings }) {
	const startFrom = ref("Lieferscheine")
	const partialDelivery = ref("Nur voll lieferbare")
	const captureMode = ref("Scan oder Auswahl")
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

	const startOptions = ["Lieferscheine", "Aufträge"]
	const partialOptions = ["Nur voll lieferbare", "Verfügbare Menge liefern"]
	const captureOptions = ["Scan oder Auswahl", "Nur Scan"]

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
			toast.success("Einstellungen gespeichert")
		} catch (error) {
			toast.error(error.messages?.join(" ") || error.message)
		}
	}

	function backToList() {
		returnTo(router, { name: "Picking" })
	}

	return {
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
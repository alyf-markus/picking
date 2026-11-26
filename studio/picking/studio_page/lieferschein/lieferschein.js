import { ref, computed, watch, onMounted } from "vue"
import { call, toast } from "frappe-ui"
import { enrichRows, splitSerials, formatQty, itemIdentity } from "@app/lib/picking.js"

// Data sources of this page: note (the Delivery Note named in the route) and settings (Picking Settings).
export default function setup({ route, router, note, settings }) {
	const noteName = route.params.name
	const lines = ref([])
	const confirmOpen = ref(false)
	const submitting = ref(false)

	// The document may still be cached from an earlier visit; reload so picked rows are current.
	onMounted(() => note.reload?.())

	// Rows need item flags, EAN and readable batch numbers on top of the document.
	watch(
		() => note.doc,
		async (doc) => {
			lines.value = doc ? await enrichRows(doc.items) : []
		},
		{ immediate: true },
	)

	const loaded = computed(() => Boolean(note.doc))
	const pickedCount = computed(() => lines.value.filter((row) => row.has_item_scanned).length)
	const allPicked = computed(() => lines.value.length > 0 && pickedCount.value === lines.value.length)
	const progressLabel = computed(() => {
		const counted = `${pickedCount.value} von ${lines.value.length} gepickt`
		return allPicked.value ? `Versandbereit · ${counted}` : counted
	})
	const progressValue = computed(() =>
		lines.value.length ? Math.round((pickedCount.value / lines.value.length) * 100) : 0,
	)

	const noteMeta = computed(() => {
		const doc = note.doc
		if (!doc) return ""
		const date = new Date(doc.posting_date).toLocaleDateString("de-DE")
		return `${doc.customer_name} · ${date} · ${doc.set_warehouse || lines.value[0]?.warehouse || ""}`
	})

	function lineDetail(row) {
		const parts = [itemIdentity(row)]
		if (row.has_serial_no) {
			const serials = splitSerials(row.serial_no)
			parts.push(serials.length ? `SN ${serials.join(", ")}` : "Seriennummer nötig")
		}
		if (row.has_batch_no) {
			parts.push(row.batch_id ? `Charge ${row.batch_id}` : "Charge nötig")
		}
		return parts.join(" · ")
	}

	const canSubmit = computed(() => allPicked.value && Boolean(settings.doc?.allow_submit))
	const confirmMessage = computed(
		() => `Lieferschein ${noteName} wird gebucht. Der Bestand wird dabei abgebucht; das lässt sich nur durch Stornieren im Desk rückgängig machen.`,
	)

	// Submits the Delivery Note; ERPNext validates stock, serial numbers and batches here.
	async function submitNote() {
		confirmOpen.value = false
		submitting.value = true
		try {
			const doc = await call("frappe.client.get", { doctype: "Delivery Note", name: noteName })
			await call("frappe.client.submit", { doc })
			toast.success(`Lieferschein ${noteName} gebucht`)
			backToList()
		} catch (error) {
			toast.error(error.messages?.join(" ") || error.message)
		} finally {
			submitting.value = false
		}
	}

	function openLine(rowName) {
		router.push({ name: "Position", params: { name: noteName, row: rowName } })
	}

	function backToList() {
		router.push({ name: "Picking" })
	}

	return {
		noteName,
		loaded,
		lines,
		allPicked,
		progressLabel,
		progressValue,
		noteMeta,
		lineDetail,
		formatQty,
		openLine,
		backToList,
		canSubmit,
		confirmOpen,
		confirmMessage,
		submitting,
		submitNote,
	}
}
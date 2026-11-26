import { ref, computed, watch, onMounted } from "vue"
import { call, toast } from "frappe-ui"
import { enrichRows, splitSerials, formatQty, itemIdentity } from "@app/lib/picking.js"

function errorText(error) {
	return error.messages?.join(" ") || error.message
}

// Data sources of this page: note (the Delivery Note named in the route) and settings (Picking Settings).
// Opening the page claims the note for the current user ("In Bearbeitung"); a note claimed by
// someone else is read-only until it is taken over.
export default function setup({ route, router, note, settings }) {
	const noteName = route.params.name
	const lines = ref([])
	const claim = ref(null) // { claimed, picking_user, picking_user_name, picking_started_at }
	const confirmOpen = ref(false)
	const takeOverOpen = ref(false)
	const submitting = ref(false)

	async function claimNote(takeOver = false) {
		try {
			claim.value = await call("picking.actions.claim_note", { delivery_note: noteName, take_over: takeOver ? 1 : 0 })
		} catch (error) {
			toast.error(errorText(error))
		}
	}

	onMounted(() => {
		// The document may still be cached from an earlier visit; reload so picked rows are current.
		note.reload?.()
		if (noteName) claimNote()
	})

	// Rows need item flags, EAN and readable batch numbers on top of the document.
	watch(
		() => note.doc,
		async (doc) => {
			lines.value = doc ? await enrichRows(doc.items) : []
		},
		{ immediate: true },
	)

	const loaded = computed(() => Boolean(note.doc))
	const canEdit = computed(() => Boolean(claim.value?.claimed))
	const claimedByOther = computed(() => Boolean(claim.value && !claim.value.claimed))
	const claimHint = computed(() => {
		if (!claimedByOther.value) return ""
		const since = new Date(claim.value.picking_started_at).toLocaleString("de-DE", {
			dateStyle: "short",
			timeStyle: "short",
		})
		return `In Bearbeitung von ${claim.value.picking_user_name} seit ${since}. Nur lesend geöffnet.`
	})
	const takeOverMessage = computed(() =>
		claimedByOther.value
			? `${claim.value.picking_user_name} bearbeitet diesen Lieferschein. Nach dem Übernehmen kann nur noch der neue Bearbeiter daran arbeiten.`
			: "",
	)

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

	const canSubmit = computed(() => canEdit.value && allPicked.value && Boolean(settings.doc?.allow_submit))
	const confirmMessage = computed(
		() => `Lieferschein ${noteName} wird gebucht. Der Bestand wird dabei abgebucht; das lässt sich nur durch Stornieren im Desk rückgängig machen.`,
	)

	// Submits the Delivery Note; ERPNext validates stock, serial numbers and batches here.
	async function submitNote() {
		confirmOpen.value = false
		submitting.value = true
		try {
			await call("picking.actions.submit_note", { delivery_note: noteName })
			toast.success(`Lieferschein ${noteName} gebucht`)
			backToList()
		} catch (error) {
			toast.error(errorText(error))
		} finally {
			submitting.value = false
		}
	}

	async function takeOver() {
		takeOverOpen.value = false
		await claimNote(true)
	}

	async function releaseNote() {
		try {
			await call("picking.actions.release_note", { delivery_note: noteName })
			backToList()
		} catch (error) {
			toast.error(errorText(error))
		}
	}

	function openLine(rowName) {
		if (!canEdit.value) {
			toast.error("Der Lieferschein ist in Bearbeitung von jemand anderem. Bitte zuerst übernehmen.")
			return
		}
		router.push({ name: "Position", params: { name: noteName, row: rowName } })
	}

	function backToList() {
		router.push({ name: "Picking" })
	}

	return {
		noteName,
		loaded,
		lines,
		canEdit,
		claimedByOther,
		claimHint,
		takeOverOpen,
		takeOverMessage,
		takeOver,
		releaseNote,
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

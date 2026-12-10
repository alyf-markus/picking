import { ref, computed, onMounted } from "vue"
import { call, toast } from "frappe-ui"
import { splitSerials, formatQty, itemIdentity, returnTo } from "@app/lib/picking.js"
import { __, loadTranslations, userLocale } from "@app/lib/i18n.js"

function errorText(error) {
	return error.messages?.join(" ") || error.message
}

// Data source of this page: note (API Resource picking.api.get_note for the Delivery Note in the route).
// Opening the page does not claim the note; the first pick does. A note claimed by someone
// else is read-only until it is taken over.
export default function setup({ route, router, note }) {
	loadTranslations()
	const noteName = route.params.name
	const confirmOpen = ref(false)
	const takeOverOpen = ref(false)
	const submitting = ref(false)

	onMounted(() => {
		// The data may still be cached from an earlier visit; reload so picked rows are current.
		note.reload?.()
	})

	const lines = computed(() => note.data?.lines || [])
	const loaded = computed(() => Boolean(note.data))
	const loadError = computed(() => (note.error ? errorText(note.error) : ""))
	const linesEmptyText = computed(() => (note.error ? "" : __("Loading …")))
	const claim = computed(() => note.data?.claim || {}) // { picking_user, picking_user_name, picking_started_at, claimed_by_me }
	const claimedByOther = computed(() => Boolean(claim.value.picking_user) && !claim.value.claimed_by_me)
	const canEdit = computed(() => loaded.value && !claimedByOther.value)
	const claimHint = computed(() => {
		if (!claimedByOther.value) return ""
		const since = new Date(claim.value.picking_started_at).toLocaleString(userLocale(), {
			dateStyle: "short",
			timeStyle: "short",
		})
		return __("Being picked by {0} since {1}. Opened read-only.", [claim.value.picking_user_name, since])
	})
	const takeOverMessage = computed(() =>
		claimedByOther.value
			? __("{0} is picking this delivery note. After taking it over, only the new picker can work on it.", [
					claim.value.picking_user_name,
				])
			: "",
	)

	// Services and bundle parents (needs_pick 0) are delivered without a pick.
	const linesToPick = computed(() => lines.value.filter((row) => row.needs_pick))
	const pickedCount = computed(() => linesToPick.value.filter((row) => row.has_item_scanned).length)
	const allPicked = computed(() => pickedCount.value === linesToPick.value.length && lines.value.length > 0)
	const progressLabel = computed(() => {
		const counted = __("{0} of {1} picked", [pickedCount.value, linesToPick.value.length])
		return allPicked.value ? __("Ready to ship · {0}", [counted]) : counted
	})
	const progressValue = computed(() =>
		linesToPick.value.length ? Math.round((pickedCount.value / linesToPick.value.length) * 100) : 100,
	)

	const noteMeta = computed(() => {
		const data = note.data
		if (!data) return ""
		const date = new Date(data.posting_date).toLocaleDateString(userLocale())
		return `${data.customer_name} · ${date} · ${data.warehouse || ""}`
	})

	function lineDetail(row) {
		const parts = [itemIdentity(row)]
		if (!row.needs_pick) parts.push(__("Not a stock item, delivered without picking"))
		if (row.has_serial_no) {
			const serials = splitSerials(row.serial_no)
			parts.push(serials.length ? __("SN {0}", [serials.join(", ")]) : __("Serial number needed"))
		}
		if (row.has_batch_no) {
			parts.push(row.batch_id ? __("Batch {0}", [row.batch_id]) : __("Batch needed"))
		}
		if (row.has_item_scanned && row.picked_by_name) {
			const time = row.picked_at
				? ` · ${new Date(row.picked_at).toLocaleTimeString(userLocale(), { hour: "2-digit", minute: "2-digit" })}`
				: ""
			parts.push(__("picked by {0}", [row.picked_by_name]) + time)
		}
		if (row.shortfall_reason) parts.push(__("Shortfall: {0}", [row.shortfall_reason]))
		return parts.join(" · ")
	}

	const canSubmit = computed(() => canEdit.value && allPicked.value && Boolean(note.data?.allow_submit))
	const confirmMessage = computed(
		() =>
			__(
				"Delivery note {0} will be submitted. This books the stock out; only cancelling it in the desk undoes that.",
				[noteName],
			),
	)

	// Submits the Delivery Note; ERPNext validates stock, serial numbers and batches here.
	async function submitNote() {
		confirmOpen.value = false
		submitting.value = true
		try {
			await call("picking.actions.submit_note", { delivery_note: noteName })
			toast.success(__("Delivery note {0} submitted", [noteName]))
			backToList()
		} catch (error) {
			toast.error(errorText(error))
		} finally {
			submitting.value = false
		}
	}

	async function takeOver() {
		takeOverOpen.value = false
		try {
			await call("picking.actions.claim_note", { delivery_note: noteName, take_over: 1 })
			await note.reload()
		} catch (error) {
			toast.error(errorText(error))
		}
	}

	// The back arrow: a note the user claimed but did not pick on is released.
	async function leave() {
		if (claim.value.claimed_by_me) {
			try {
				await call("picking.actions.release_note", { delivery_note: noteName, only_if_unpicked: 1 })
			} catch (error) {
				toast.error(errorText(error))
			}
		}
		backToList()
	}

	function openLine(rowName) {
		if (!lines.value.find((row) => row.name === rowName)?.needs_pick) return
		if (!canEdit.value) {
			toast.error(__("Someone else is picking this delivery note. Please take it over first."))
			return
		}
		router.push({ name: "Position", params: { name: noteName, row: rowName } })
	}

	function backToList() {
		returnTo(router, { name: "Picking" })
	}

	return {
		__,
		noteName,
		loaded,
		loadError,
		linesEmptyText,
		reload: () => note.reload(),
		lines,
		canEdit,
		claimedByOther,
		claimHint,
		takeOverOpen,
		takeOverMessage,
		takeOver,
		leave,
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

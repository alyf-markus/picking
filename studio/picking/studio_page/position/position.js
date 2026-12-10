import { ref, computed, nextTick, watch } from "vue"
import { call } from "frappe-ui"
import { itemIdentity, returnTo } from "@app/lib/picking.js"
import { __, loadTranslations } from "@app/lib/i18n.js"

const SCAN_INPUT_ID = "pick-scan"

function focusScanInput() {
	nextTick(() => document.getElementById(SCAN_INPUT_ID)?.focus())
}

function errorText(error) {
	return error.messages?.join(" ") || error.message
}

// Data source of this page: pickLine (API Resource picking.api.get_line for the row in the route).
// Codes are checked and lines saved on the server (picking.actions). This script keeps what
// the picker captured until it is confirmed.
export default function setup({ route, router, pickLine }) {
	loadTranslations()
	const noteName = route.params.name
	const rowName = route.params.row

	const line = ref(null)
	const serials = ref([]) // readable serial numbers captured for this line
	const batch = ref(null) // { name, batch_id }
	const scanCode = ref("")
	const message = ref({ text: "", theme: "gray" })
	const saving = ref(false)
	const scanning = ref(false) // a code is being checked on the server
	const selectedChoice = ref(null)
	const resetOpen = ref(false)
	const checkOpen = ref(false) // asks before removing the line or saving a large shortfall
	const shortfallReason = ref("")
	// Picked quantity in the row's UOM, prefilled with the full quantity. Less means a shortfall.
	const pickQty = ref(0)

	const ownOrder = computed(() => line.value?.sales_order || "")
	const scanOnly = computed(() => line.value?.capture_mode === "Scan only")
	// The number input may hand over a string; clamp to 0 … full quantity.
	const pickedQty = computed(() => Math.min(Math.max(Number(pickQty.value) || 0, 0), line.value?.qty || 0))
	const pickedStockQty = computed(() => (line.value ? pickedQty.value * line.value.conversion_factor : 0))
	const isShortfall = computed(() => Boolean(line.value) && pickedQty.value < line.value.qty)
	const neededSerials = computed(() => (line.value?.has_serial_no ? pickedStockQty.value : 0))
	const canReset = computed(() => Boolean(line.value?.has_item_scanned))

	// Enter in or leaving the quantity field. A value above the line's quantity is most likely a
	// scan that went into this field: restore the full quantity. Enter sends focus to the scan
	// field; leaving does not, so a tap on the shortfall reason keeps its focus.
	function leaveQty(focusScan = true) {
		if (!line.value) return
		const typed = Number(pickQty.value)
		if (Number.isNaN(typed) || typed < 0 || typed > line.value.qty) {
			showMessage(
				__("Quantity {0} is not valid (at most {1} {2}) and was reset. Please scan into the scan field.", [
					pickQty.value,
					line.value.qty,
					line.value.uom,
				]),
				"amber",
			)
			pickQty.value = line.value.qty
		}
		if (focusScan) focusScanInput()
	}

	function decreaseQty() {
		pickQty.value = Math.max(pickedQty.value - 1, 0)
		focusScanInput()
	}

	function increaseQty() {
		pickQty.value = Math.min(pickedQty.value + 1, line.value.qty)
		focusScanInput()
	}

	const shortfallReasons = computed(() => [
		{ label: __("Select a reason …"), value: "" },
		...(line.value?.shortfall_reasons || []).map((reason) => ({ label: reason, value: reason })),
	])

	const canConfirm = computed(() => {
		if (!line.value) return false
		if (isShortfall.value && !shortfallReason.value) return false
		if (pickedQty.value === 0) return true
		if (line.value.has_serial_no && serials.value.length !== neededSerials.value) return false
		if (line.value.has_batch_no && !batch.value) return false
		return true
	})

	function showMessage(text, theme) {
		message.value = { text, theme }
	}

	// Serials captured earlier may since have been reserved for another order;
	// ERPNext would then refuse to submit the Delivery Note.
	function warnAboutForeignReservations() {
		const foreign = line.value.serials.filter(
			(serial) =>
				serials.value.includes(serial.serial_no) && serial.reserved_for && serial.reserved_for !== ownOrder.value,
		)
		if (!foreign.length) return
		const list = foreign.map((serial) => __("{0} (sales order {1})", [serial.serial_no, serial.reserved_for])).join(", ")
		showMessage(__("Reserved for another sales order: {0}. Please remove and capture again.", [list]), "red")
	}

	// A scanned or chosen code: the server resolves it (serial number, batch, item code or EAN)
	// and checks it against the line and what is captured so far.
	async function captureCode(code) {
		// Scanners can read a code twice: ignore scans while one is checked or the line is saved.
		if (scanning.value || saving.value) {
			showMessage(__("Please wait, the last scan is still being checked."), "amber")
			return
		}
		scanning.value = true
		try {
			const result = await call("picking.actions.scan", {
				delivery_note: noteName,
				row: rowName,
				code,
				qty: pickedQty.value,
				serial_nos: serials.value,
			})
			showMessage(result.message, result.theme)
			if (!result.accepted) return
			if (result.kind === "serial" && !serials.value.includes(result.serial_no)) {
				serials.value = [...serials.value, result.serial_no]
			}
			if (result.kind === "batch") batch.value = { name: result.batch_no, batch_id: result.batch_id }
		} catch (error) {
			showMessage(errorText(error), "red")
			return
		} finally {
			scanning.value = false
		}
		if (canConfirm.value) await confirmPicked()
	}

	async function handleScan() {
		const code = scanCode.value.trim()
		scanCode.value = ""
		focusScanInput()
		if (code && line.value) await captureCode(code)
	}

	const showChoices = computed(() =>
		Boolean(line.value && !scanOnly.value && (line.value.has_serial_no || line.value.has_batch_no)),
	)

	// Own reserved serials first; serials held by other orders or other notes are left out.
	const choiceOptions = computed(() => {
		if (!line.value) return []
		if (line.value.has_serial_no) {
			const choices = line.value.serials.filter(
				(serial) =>
					!serials.value.includes(serial.serial_no) &&
					!serial.taken_on &&
					(!serial.reserved_for || serial.reserved_for === ownOrder.value),
			)
			const own = choices.filter((serial) => serial.reserved_for)
			const free = choices.filter((serial) => !serial.reserved_for)
			return [
				...own.map((serial) => ({ label: __("{0} · reserved", [serial.serial_no]), value: serial.serial_no })),
				...free.map((serial) => ({ label: serial.serial_no, value: serial.serial_no })),
			]
		}
		const own = line.value.batches.filter((found) => found.reserved_for_own)
		const batches = own.length ? own : line.value.batches.filter((found) => found.free_qty > 0)
		return batches.map((found) => ({
			label: found.reserved_for_own
				? __("{0} · reserved", [found.batch_id])
				: __("{0} · {1} free", [found.batch_id, found.free_qty]),
			value: found.batch_id,
		}))
	})

	const choicePlaceholder = computed(() =>
		line.value?.has_serial_no ? __("or select a serial number …") : __("or select a batch …"),
	)

	// A choice from the dropdown counts like a scan of that serial number or batch.
	watch(selectedChoice, async (code) => {
		if (!code) return
		selectedChoice.value = null
		focusScanInput()
		await captureCode(code)
	})

	function removeSerial(serial_no) {
		serials.value = serials.value.filter((serial) => serial !== serial_no)
		focusScanInput()
	}

	// Removing the line and a shortfall of more than half the quantity are confirmed in a dialog.
	const isLargeShortfall = computed(() => Boolean(line.value) && pickedQty.value < line.value.qty / 2)
	const checkTitle = computed(() => (pickedQty.value === 0 ? __("Remove line?") : __("Large shortfall?")))
	const checkMessage = computed(() => {
		if (!line.value) return ""
		if (pickedQty.value === 0) {
			return __("The line is removed from the delivery note and the shortfall is reported.")
		}
		return __("Only {0} of {1} {2} picked. Is the quantity right?", [pickedQty.value, line.value.qty, line.value.uom])
	})

	function confirmPicked() {
		if (!canConfirm.value || saving.value) return
		if (isLargeShortfall.value) {
			checkOpen.value = true
			return
		}
		return saveLine()
	}

	async function saveLine() {
		checkOpen.value = false
		if (saving.value) return
		saving.value = true
		try {
			if (pickedQty.value === 0) {
				await call("picking.actions.remove_line", {
					delivery_note: noteName,
					row: rowName,
					shortfall_reason: shortfallReason.value,
				})
			} else {
				await call("picking.actions.confirm_line", {
					delivery_note: noteName,
					row: rowName,
					qty: pickedQty.value,
					serial_nos: serials.value,
					batch_no: batch.value?.name,
					shortfall_reason: isShortfall.value ? shortfallReason.value : null,
				})
			}
			backToNote()
		} catch (error) {
			showMessage(errorText(error), "red")
		} finally {
			saving.value = false
		}
	}

	async function resetLine() {
		resetOpen.value = false
		saving.value = true
		try {
			await call("picking.actions.reset_line", { delivery_note: noteName, row: rowName })
			await pickLine.reload()
			showMessage(__("Pick reset. The line can be picked again."), "green")
		} catch (error) {
			showMessage(errorText(error), "red")
		} finally {
			saving.value = false
		}
	}

	function backToNote() {
		returnTo(router, { name: "Lieferschein", params: { name: noteName } })
	}

	const scanPlaceholder = computed(() => {
		if (line.value?.has_serial_no) return __("Scan or enter a serial number")
		if (line.value?.has_batch_no) return __("Scan or enter a batch")
		return __("Scan item code or EAN")
	})
	const serialRows = computed(() => serials.value.map((serial_no) => ({ serial_no })))
	const serialProgress = computed(() => __("Serial numbers {0} of {1}", [serials.value.length, neededSerials.value]))
	const batchLabel = computed(() => (batch.value ? __("Batch {0}", [batch.value.batch_id]) : __("No batch captured yet")))
	const qtyOfLabel = computed(() => (line.value ? __("of {0} {1}", [line.value.qty, line.value.uom]) : ""))
	const confirmLabel = computed(() => {
		if (pickedQty.value === 0) return __("Remove line")
		return isShortfall.value ? __("Picked (shortfall)") : __("Picked")
	})
	const shortfallHint = computed(() => {
		if (!isShortfall.value) return ""
		if (pickedQty.value === 0) return __("Nothing picked: the line is removed from the delivery note and reported.")
		const missing = line.value.qty - pickedQty.value
		const rest = ownOrder.value ? " " + __("The rest stays open in the sales order.") : ""
		const cut = __("Shortfall {0} {1}: the delivery note is cut to {2} and the shortfall is reported.", [
			missing,
			line.value.uom,
			pickedQty.value,
		])
		return cut + rest
	})
	const identity = computed(() => (line.value ? itemIdentity(line.value) : ""))
	const lineMeta = computed(() => {
		if (!line.value) return ""
		const order = ownOrder.value ? ` · ${ownOrder.value}` : ""
		return `${noteName}${order} · ${line.value.warehouse}`
	})
	const messageTitle = computed(() => ({ green: __("Captured"), amber: __("Please note"), red: __("Not possible") })[message.value.theme] || "")
	const resetMessage =
		__("The line is set back to “not picked”. Captured serial numbers and batch are cleared.")

	// Runs last: it uses the helpers above, and the data source is already loaded at setup.
	watch(
		() => pickLine.data,
		(data) => {
			if (!data) return
			line.value = data
			pickQty.value = data.qty
			shortfallReason.value = ""
			serials.value = data.serial_nos
			batch.value = data.batch_no ? { name: data.batch_no, batch_id: data.batch_id } : null
			focusScanInput()
			warnAboutForeignReservations()
		},
		{ immediate: true },
	)

	return {
		__,
		scanInputId: SCAN_INPUT_ID,
		line,
		scanCode,
		scanPlaceholder,
		scanOnly,
		showChoices,
		choiceOptions,
		choicePlaceholder,
		selectedChoice,
		message,
		messageTitle,
		saving,
		canConfirm,
		canReset,
		resetOpen,
		resetMessage,
		checkOpen,
		checkTitle,
		checkMessage,
		saveLine,
		leaveQty,
		loadError: computed(() => (pickLine.error ? errorText(pickLine.error) : "")),
		reload: () => pickLine.reload(),
		serialRows,
		serialProgress,
		batchLabel,
		pickQty,
		decreaseQty,
		increaseQty,
		isShortfall,
		shortfallReason,
		shortfallReasons,
		qtyOfLabel,
		confirmLabel,
		shortfallHint,
		identity,
		lineMeta,
		handleScan,
		removeSerial,
		confirmPicked,
		resetLine,
		backToNote,
	}
}

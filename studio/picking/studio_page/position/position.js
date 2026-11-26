import { ref, computed, nextTick, watch } from "vue"
import { call } from "frappe-ui"
import {
	loadNote,
	loadSettings,
	splitSerials,
	itemIdentity,
	fetchReservedEntries,
	replaceReservedSerial,
	removeNoteRow,
} from "@app/lib/picking.js"

const SCAN_INPUT_ID = "pick-scan"

function focusScanInput() {
	nextTick(() => document.getElementById(SCAN_INPUT_ID)?.focus())
}

async function findSerial(code) {
	const rows = await call("frappe.client.get_list", {
		doctype: "Serial No",
		fields: ["name", "serial_no", "item_code", "warehouse", "status"],
		or_filters: { serial_no: code, name: code },
		limit_page_length: 1,
	})
	return rows[0]
}

async function findBatch(code) {
	const rows = await call("frappe.client.get_list", {
		doctype: "Batch",
		fields: ["name", "batch_id", "item", "disabled"],
		or_filters: { batch_id: code, name: code },
		limit_page_length: 1,
	})
	return rows[0]
}

async function findItemByBarcode(code) {
	const rows = await call("frappe.client.get_list", {
		doctype: "Item",
		fields: ["name"],
		filters: [["Item Barcode", "barcode", "=", code]],
		limit_page_length: 1,
	})
	return rows[0]?.name
}

// Active serial numbers of the item in the warehouse, in the same shape as findSerial.
async function fetchAvailableSerials(line) {
	return call("frappe.client.get_list", {
		doctype: "Serial No",
		fields: ["name", "serial_no", "item_code", "warehouse", "status"],
		filters: [
			["item_code", "=", line.item_code],
			["warehouse", "=", line.warehouse],
			["status", "=", "Active"],
		],
		order_by: "serial_no asc",
		limit_page_length: 0,
	})
}

// Serial numbers captured on other draft Delivery Note rows, as { serial_no: note name }.
async function fetchTakenSerials(line) {
	const rows = await call("frappe.client.get_list", {
		doctype: "Delivery Note",
		fields: ["name", "items.serial_no"],
		filters: [
			["Delivery Note", "docstatus", "=", 0],
			["Delivery Note Item", "item_code", "=", line.item_code],
			["Delivery Note Item", "name", "!=", line.name],
			["Delivery Note Item", "serial_no", "is", "set"],
		],
		limit_page_length: 0,
	})
	const noteBySerial = {}
	for (const row of rows) {
		for (const serial_no of splitSerials(row.serial_no)) noteBySerial[serial_no] = row.name
	}
	return noteBySerial
}

// Batches with stock in the warehouse, in the same shape as findBatch plus qty.
// qty is the physical stock: ignore_reserved_stock keeps ERPNext from subtracting
// reservations, because freeBatchQty subtracts those of other orders itself.
async function fetchAvailableBatches(line) {
	const stock = await call("erpnext.stock.doctype.batch.batch.get_batch_qty", {
		item_code: line.item_code,
		warehouse: line.warehouse,
		ignore_reserved_stock: 1,
	})
	const inStock = stock.filter((row) => row.qty > 0)
	if (!inStock.length) return []

	const batches = await call("frappe.client.get_list", {
		doctype: "Batch",
		fields: ["name", "batch_id", "item", "disabled"],
		filters: [["name", "in", inStock.map((row) => row.batch_no)]],
		limit_page_length: 0,
	})
	const batchByName = {}
	for (const batch of batches) batchByName[batch.name] = batch
	return inStock.map((row) => ({ ...batchByName[row.batch_no], qty: row.qty }))
}

export default function setup({ route, router }) {
	const noteName = route.params.name
	const rowName = route.params.row

	const settings = ref(null)
	const line = ref(null)
	const serials = ref([]) // readable serial numbers captured for this line
	const batch = ref(null) // { name, batch_id }
	const scanCode = ref("")
	const message = ref({ text: "", theme: "gray" })
	const saving = ref(false)
	const availableSerials = ref([])
	const availableBatches = ref([])
	const takenSerials = ref({})
	const reservedEntries = ref([])
	// Reserved serials of this line's order that a captured serial replaces:
	// [{ newName, oldName, reservation }]
	const replacements = ref([])
	const selectedChoice = ref(null)
	// Picked quantity in the row's UOM, prefilled with the full quantity. Less means a shortfall.
	const pickQty = ref(0)

	if (noteName && rowName) {
		Promise.all([loadNote(noteName), loadSettings()]).then(async ([note, loadedSettings]) => {
			settings.value = loadedSettings
			line.value = note.items.find((row) => row.name === rowName)
			pickQty.value = line.value.qty
			serials.value = splitSerials(line.value.serial_no)
			batch.value = line.value.batch_no ? { name: line.value.batch_no, batch_id: line.value.batch_id } : null
			focusScanInput()
			reservedEntries.value = await fetchReservedEntries(line.value.warehouse, line.value.item_code)
			if (line.value.has_serial_no) {
				takenSerials.value = await fetchTakenSerials(line.value)
				availableSerials.value = await fetchAvailableSerials(line.value)
				warnAboutForeignReservations()
			}
			if (line.value.has_batch_no) availableBatches.value = await fetchAvailableBatches(line.value)
		})
	}

	const ownOrder = computed(() => line.value?.against_sales_order || "")
	const scanOnly = computed(() => settings.value?.capture_mode === "Nur Scan")
	const allowOverride = computed(() => Boolean(settings.value?.allow_serial_override))
	// The number input may hand over a string; clamp to 0 … full quantity.
	const pickedQty = computed(() => Math.min(Math.max(Number(pickQty.value) || 0, 0), line.value?.qty || 0))
	const pickedStockQty = computed(() => (line.value ? pickedQty.value * line.value.conversion_factor : 0))
	const isShortfall = computed(() => Boolean(line.value) && pickedQty.value < line.value.qty)
	const neededSerials = computed(() => (line.value?.has_serial_no ? pickedStockQty.value : 0))

	function decreaseQty() {
		pickQty.value = Math.max(pickedQty.value - 1, 0)
		focusScanInput()
	}

	function increaseQty() {
		pickQty.value = Math.min(pickedQty.value + 1, line.value.qty)
		focusScanInput()
	}

	// --- Reservations ---------------------------------------------------------

	const reservationBySerial = computed(() => {
		const bySerial = {}
		for (const entry of reservedEntries.value) {
			if (entry.serialName) bySerial[entry.serialName] = entry
		}
		return bySerial
	})

	const serialNumberByName = computed(() => {
		const byName = {}
		for (const serial of availableSerials.value) byName[serial.name] = serial.serial_no
		return byName
	})

	// Reserved serials of the own order that are neither captured nor replaced yet.
	function openOwnReservations() {
		return reservedEntries.value.filter(
			(entry) =>
				entry.serialName &&
				entry.salesOrder === ownOrder.value &&
				!serials.value.includes(serialNumberByName.value[entry.serialName]) &&
				!replacements.value.some((replacement) => replacement.oldName === entry.serialName),
		)
	}

	// True when every remaining slot belongs to a reserved serial of the own order,
	// so an unreserved serial has to replace one of them.
	function unreservedNeedsReplacement() {
		const remainingSlots = neededSerials.value - serials.value.length
		return openOwnReservations().length >= remainingSlots
	}

	const ownReservedBatchNames = computed(() =>
		reservedEntries.value
			.filter((entry) => entry.batchName && entry.salesOrder === ownOrder.value)
			.map((entry) => entry.batchName),
	)

	// Batch stock minus what other orders hold of it.
	function freeBatchQty(batchName) {
		const stock = availableBatches.value.find((found) => found.name === batchName)?.qty || 0
		const heldByOthers = reservedEntries.value
			.filter((entry) => entry.batchName === batchName && entry.salesOrder !== ownOrder.value)
			.reduce((sum, entry) => sum + entry.qty, 0)
		return stock - heldByOthers
	}

	// --- Capture rules --------------------------------------------------------

	const canConfirm = computed(() => {
		if (!line.value) return false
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
		const foreign = availableSerials.value.filter((serial) => {
			const reservation = reservationBySerial.value[serial.name]
			return serials.value.includes(serial.serial_no) && reservation && reservation.salesOrder !== ownOrder.value
		})
		if (!foreign.length) return
		const list = foreign
			.map((serial) => `${serial.serial_no} (Auftrag ${reservationBySerial.value[serial.name].salesOrder})`)
			.join(", ")
		showMessage(`Reserviert für einen anderen Auftrag: ${list}. Bitte entfernen und neu erfassen.`, "red")
	}

	function addSerial(serial) {
		const item = line.value
		if (serial.item_code !== item.item_code) {
			return showMessage(`Seriennummer ${serial.serial_no} gehört zu Artikel ${serial.item_code}.`, "red")
		}
		if (serial.warehouse !== item.warehouse) {
			return showMessage(`Seriennummer ${serial.serial_no} liegt nicht im Lager ${item.warehouse}.`, "red")
		}
		const otherNote = takenSerials.value[serial.serial_no]
		if (otherNote) {
			return showMessage(`Seriennummer ${serial.serial_no} ist schon auf Lieferschein ${otherNote} erfasst.`, "red")
		}
		if (serials.value.includes(serial.serial_no)) {
			return showMessage(`Seriennummer ${serial.serial_no} ist schon erfasst.`, "amber")
		}
		if (serials.value.length >= neededSerials.value) {
			return showMessage(`Es sind schon alle ${neededSerials.value} Seriennummern erfasst.`, "amber")
		}

		const reservation = reservationBySerial.value[serial.name]
		if (reservation && reservation.salesOrder !== ownOrder.value) {
			return showMessage(
				`Seriennummer ${serial.serial_no} ist für Auftrag ${reservation.salesOrder} reserviert.`,
				"red",
			)
		}

		if (!reservation && unreservedNeedsReplacement()) {
			const replaced = openOwnReservations()[0]
			const replacedNumber = serialNumberByName.value[replaced.serialName] || replaced.serialName
			if (!allowOverride.value) {
				return showMessage(
					`Für Auftrag ${ownOrder.value} ist Seriennummer ${replacedNumber} reserviert. Bitte diese erfassen.`,
					"red",
				)
			}
			replacements.value = [
				...replacements.value,
				{ newName: serial.name, oldName: replaced.serialName, reservation: replaced.reservation },
			]
			serials.value = [...serials.value, serial.serial_no]
			return showMessage(
				`Seriennummer ${serial.serial_no} ersetzt die reservierte ${replacedNumber}. Die alte wird beim Speichern frei.`,
				"amber",
			)
		}

		serials.value = [...serials.value, serial.serial_no]
		showMessage(`Seriennummer ${serial.serial_no} erfasst.`, "green")
	}

	function setBatch(found) {
		if (found.item !== line.value.item_code) {
			return showMessage(`Charge ${found.batch_id} gehört zu Artikel ${found.item}.`, "red")
		}
		if (found.disabled) {
			return showMessage(`Charge ${found.batch_id} ist deaktiviert.`, "red")
		}
		const ownBatches = ownReservedBatchNames.value
		if (ownBatches.length && !ownBatches.includes(found.name)) {
			return showMessage(`Für Auftrag ${ownOrder.value} ist eine andere Charge reserviert.`, "red")
		}
		const free = freeBatchQty(found.name)
		if (free < pickedStockQty.value) {
			return showMessage(`Von Charge ${found.batch_id} sind nur ${free} frei.`, "red")
		}
		batch.value = { name: found.name, batch_id: found.batch_id }
		showMessage(`Charge ${found.batch_id} erfasst.`, "green")
	}

	// Serial number first, then batch, then item code or EAN as a fallback.
	async function handleScan() {
		const code = scanCode.value.trim()
		scanCode.value = ""
		focusScanInput()
		if (!code || !line.value) return

		const serial = line.value.has_serial_no ? await findSerial(code) : null
		if (serial) {
			addSerial(serial)
		} else {
			const foundBatch = line.value.has_batch_no ? await findBatch(code) : null
			if (foundBatch) {
				setBatch(foundBatch)
			} else {
				const itemCode = code === line.value.item_code ? code : await findItemByBarcode(code)
				if (!itemCode) {
					return showMessage(`Code ${code} wurde nicht gefunden.`, "red")
				}
				if (itemCode !== line.value.item_code) {
					return showMessage(`Code ${code} gehört zu Artikel ${itemCode}, nicht zu dieser Position.`, "red")
				}
				if (line.value.has_serial_no) {
					return showMessage("Artikel erkannt. Bitte die Seriennummer scannen.", "amber")
				}
				if (line.value.has_batch_no) {
					return showMessage("Artikel erkannt. Bitte die Charge scannen.", "amber")
				}
				showMessage("Artikel erkannt.", "green")
			}
		}

		if (canConfirm.value) await confirmPicked()
	}

	// --- Dropdown -------------------------------------------------------------

	const showChoices = computed(() =>
		Boolean(line.value && !scanOnly.value && (line.value.has_serial_no || line.value.has_batch_no)),
	)

	// Own reserved serials first; serials held by other orders or other notes are left out.
	const choiceOptions = computed(() => {
		if (!line.value) return []
		if (line.value.has_serial_no) {
			const replacementNeeded = unreservedNeedsReplacement()
			const own = []
			const free = []
			for (const serial of availableSerials.value) {
				if (serials.value.includes(serial.serial_no) || takenSerials.value[serial.serial_no]) continue
				const reservation = reservationBySerial.value[serial.name]
				if (reservation && reservation.salesOrder === ownOrder.value) {
					own.push({ label: `${serial.serial_no} · reserviert`, value: serial.name })
				} else if (!reservation && (!replacementNeeded || allowOverride.value)) {
					free.push({ label: serial.serial_no, value: serial.name })
				}
			}
			return [...own, ...free]
		}
		const ownBatches = ownReservedBatchNames.value
		return availableBatches.value
			.filter((found) => (ownBatches.length ? ownBatches.includes(found.name) : freeBatchQty(found.name) > 0))
			.map((found) => ({
				label: ownBatches.includes(found.name)
					? `${found.batch_id} · reserviert`
					: `${found.batch_id} · ${freeBatchQty(found.name)} frei`,
				value: found.name,
			}))
	})

	const choicePlaceholder = computed(() =>
		line.value?.has_serial_no ? "oder Seriennummer auswählen …" : "oder Charge auswählen …",
	)

	// A choice from the dropdown counts like a scan of that serial number or batch.
	watch(selectedChoice, async (name) => {
		if (!name) return
		selectedChoice.value = null
		if (line.value.has_serial_no) {
			addSerial(availableSerials.value.find((serial) => serial.name === name))
		} else {
			setBatch(availableBatches.value.find((found) => found.name === name))
		}
		focusScanInput()
		if (canConfirm.value) await confirmPicked()
	})

	function removeSerial(serial_no) {
		const serialName = availableSerials.value.find((serial) => serial.serial_no === serial_no)?.name
		serials.value = serials.value.filter((serial) => serial !== serial_no)
		replacements.value = replacements.value.filter((replacement) => replacement.newName !== serialName)
		focusScanInput()
	}

	// --- Save -----------------------------------------------------------------

	async function confirmPicked() {
		if (!canConfirm.value) return
		if (pickedQty.value === 0) return removeLine()
		if (line.value.has_batch_no && freeBatchQty(batch.value.name) < pickedStockQty.value) {
			return showMessage(`Von Charge ${batch.value.batch_id} sind nur ${freeBatchQty(batch.value.name)} frei.`, "red")
		}

		const values = { has_item_scanned: 1 }
		if (isShortfall.value) values.qty = pickedQty.value
		if (line.value.has_serial_no || line.value.has_batch_no) values.use_serial_batch_fields = 1
		if (line.value.has_serial_no) values.serial_no = serials.value.join("\n")
		if (line.value.has_batch_no) values.batch_no = batch.value.name

		saving.value = true
		try {
			for (const replacement of replacements.value) {
				await replaceReservedSerial(replacement.reservation, replacement.oldName, replacement.newName)
			}
			replacements.value = []
			await call("frappe.client.set_value", {
				doctype: "Delivery Note Item",
				name: rowName,
				fieldname: values,
			})
			backToNote()
		} catch (error) {
			showMessage(error.messages?.join(" ") || error.message, "red")
		} finally {
			saving.value = false
		}
	}

	// Nothing of this line could be picked: drop it from the draft Delivery Note.
	async function removeLine() {
		saving.value = true
		try {
			await removeNoteRow(noteName, rowName)
			backToNote()
		} catch (error) {
			showMessage(error.messages?.join(" ") || error.message, "red")
		} finally {
			saving.value = false
		}
	}

	function backToNote() {
		router.push({ name: "Lieferschein", params: { name: noteName } })
	}

	// --- View helpers ---------------------------------------------------------

	const scanPlaceholder = computed(() => {
		if (line.value?.has_serial_no) return "Seriennummer scannen oder eingeben"
		if (line.value?.has_batch_no) return "Charge scannen oder eingeben"
		return "Artikelcode oder EAN scannen"
	})
	const serialRows = computed(() => serials.value.map((serial_no) => ({ serial_no })))
	const serialProgress = computed(() => `Seriennummern ${serials.value.length} von ${neededSerials.value}`)
	const batchLabel = computed(() => (batch.value ? `Charge ${batch.value.batch_id}` : "Noch keine Charge erfasst"))
	const qtyOfLabel = computed(() => (line.value ? `von ${line.value.qty} ${line.value.uom}` : ""))
	const confirmLabel = computed(() => {
		if (pickedQty.value === 0) return "Position entfernen"
		return isShortfall.value ? "Gepickt (Fehlmenge)" : "Gepickt"
	})
	const shortfallHint = computed(() => {
		if (!isShortfall.value) return ""
		if (pickedQty.value === 0) return "Nichts gepickt: Die Position wird aus dem Lieferschein entfernt."
		const missing = line.value.qty - pickedQty.value
		const rest = ownOrder.value ? " Der Rest bleibt im Auftrag offen." : ""
		return `Fehlmenge ${missing} ${line.value.uom}: Der Lieferschein wird auf ${pickedQty.value} gekürzt.${rest}`
	})
	const identity = computed(() => (line.value ? itemIdentity(line.value) : ""))
	const lineMeta = computed(() => {
		if (!line.value) return ""
		const order = ownOrder.value ? ` · ${ownOrder.value}` : ""
		return `${noteName}${order} · ${line.value.warehouse}`
	})

	return {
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
		saving,
		canConfirm,
		serialRows,
		serialProgress,
		batchLabel,
		pickQty,
		decreaseQty,
		increaseQty,
		isShortfall,
		qtyOfLabel,
		confirmLabel,
		shortfallHint,
		identity,
		lineMeta,
		handleScan,
		removeSerial,
		confirmPicked,
		backToNote,
	}
}
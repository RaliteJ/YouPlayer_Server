// Bande de bord gauche réservée au retour mobile (swipe arrière) : partagée
// par le geste de retour (app) et la rangée de file (qui s'efface dans cette
// bande sur mobile, le retour étant prioritaire).
export const SWIPE_BACK_EDGE_PX = 40;

// Seuil du drag de réordonnancement : activation après un appui long sans
// mouvement ; tout déplacement avant ce seuil annule le hold.
export const QUEUE_REORDER_HOLD_MS = 350;
export const QUEUE_REORDER_DRAG_THRESHOLD = 10;
// Watchdog d'inactivité : un geste actif sans mouvement est annulé (statut
// visible, JAMAIS de drop automatique — le drop exige un touchend prouvé).
export const QUEUE_REORDER_WATCHDOG_MS = 10000;

// Réordonnancement « À suivre » par appui long (issue #48) : tactile via
// touch* (move non passif ; preventDefault UNIQUEMENT après activation — le
// scroll natif reste possible avant), souris séparée (capture dès le
// pointerdown). AUCUN déplacement DOM : la destination est calculée par
// géométrie (rangées dont le milieu est au-dessus du pointeur, hors source)
// au move et au drop ; indicateur `queue-reorder-target` sur la rangée cible ;
// offset visuel conservé sur la rangée soulevée. Le drop appelle onDrop
// ({ from, to, snapshot }) avec les positions affichées ; onCancel (reason)
// signale les gestes interrompus (touchcancel/touchend sans correspondance,
// watchdog, page cachée, rangée détruite) et les no-op (from === to) —
// jamais pendant le pré-hold (scroll ordinaire). APRÈS activation, la fin du
// geste est aussi écoutée en CAPTURE au document (touchend/touchcancel/
// visibilitychange — enregistrés à l'activation, retirés dans cancel()) :
// un touchend dérouté hors de la rangée n'est plus perdu ; la capture traite
// AVANT la bulle de la rangée et neutralise drag → jamais de double drop ;
// une cible DÉTACHÉE ne traverse jamais le document (spec) — le cas reste
// servi par les listeners de la rangée (lost-row). Touchcancel/fin d'un AUTRE
// doigt : ignorés (changedTouches fait foi). Retourne un détachement.
export function bindQueueReorder(row, { onDrop, snapshotOf, onCancel, rowSelector = '.queue-track',
	eligibleRows = null, watchdogMs = QUEUE_REORDER_WATCHDOG_MS } = {}) {
	row.tabIndex = 0;
	let holdTimer = null;
	let drag = null;
	let scrollFrame = null;
	let watchdogTimer = null;
	const documentListeners = [];
	const HOLD_MS = QUEUE_REORDER_HOLD_MS;
	const THRESHOLD = QUEUE_REORDER_DRAG_THRESHOLD;

	// Rangées participantes : par sélecteur (file) ou par fonction
	// d'éligibilité (« En cours » : seules les rangées présentes dans les 20
	// prochains morceaux — recalculé à chaque geste, jamais en cache).
	const rows = () => (eligibleRows ? eligibleRows() : [...row.parentElement.querySelectorAll(rowSelector)]);
	const isEligible = () => !eligibleRows || eligibleRows().includes(row);

	// Capture documentaire : enregistrée UNIQUEMENT après le hold (geste
	// actif), retirée dans cancel() — document absent = dégradation sûre.
	const addDocumentListener = (type, handler) => {
		if (!globalThis.document?.addEventListener) return;
		globalThis.document.addEventListener(type, handler, true);
		documentListeners.push([type, handler]);
	};
	const removeDocumentListeners = () => {
		for (const [type, handler] of documentListeners.splice(0)) {
			globalThis.document?.removeEventListener?.(type, handler, true);
		}
	};

	const cancel = () => {
		if (holdTimer) clearTimeout(holdTimer);
		if (watchdogTimer) clearTimeout(watchdogTimer);
		if (scrollFrame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(scrollFrame);
		watchdogTimer = null;
		holdTimer = null;
		scrollFrame = null;
		removeDocumentListeners();
		drag = null;
		row.classList.remove('queue-reorder-dragging');
		row.style.removeProperty('--reorder-offset');
		row.parentElement?.querySelectorAll('.queue-reorder-target')
			?.forEach(other => other.classList.remove('queue-reorder-target'));
	};
	row.addEventListener('dragstart', event => event.preventDefault());
	// Pas de menu natif pendant un appui long ; après un drop, un clic
	// parasite (artiste, lien) est supprimé un instant.
	row.addEventListener('contextmenu', event => {
		if (drag?.activated) event.preventDefault();
	});
	let suppressClickUntil = 0;
	row.addEventListener('click', event => {
		if (Date.now() < suppressClickUntil) {
			event.preventDefault();
			event.stopImmediatePropagation();
		}
	}, true);

	const findIndex = () => rows().indexOf(row);
	const destinationIndex = () => {
		// Destination = nombre de rangées AUTRES que la source dont le milieu
		// du rect est au-dessus du pointeur ; borné aux rangées affichées.
		const all = rows();
		const above = all.filter(other => other !== row
			&& (other.getBoundingClientRect().top + other.getBoundingClientRect().height / 2) <= drag.currentY);
		return Math.max(0, Math.min(above.length, all.length - 1));
	};
	const markTarget = () => {
		const all = rows();
		const to = destinationIndex();
		all.forEach(other => other.classList.toggle('queue-reorder-target',
			other !== row && all.filter(item => item !== row).indexOf(other) === to));
	};

	const scrollHost = () => {
		for (let node = row.parentElement; node; node = node.parentElement) {
			const style = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null;
			if (style && /(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1) return node;
		}
		return null;
	};
	const autoScroll = () => {
		if (!drag?.activated || !row.isConnected) { scrollFrame = null; return; }
		const host = scrollHost();
		if (host) {
			const rect = host.getBoundingClientRect();
			const margin = 48;
			const before = host.scrollTop;
			if (drag.currentY < rect.top + margin) host.scrollTop -= 12;
			else if (drag.currentY > rect.bottom - margin) host.scrollTop += 12;
			// Compenser la variation de scrollTop : la rangée reste ancrée
			// au doigt pendant que le conteneur défile.
			drag.scrollCompensation = (drag.scrollCompensation || 0) + (host.scrollTop - before);
			updateDragOffset();
		}
		// La destination suit le scroll (les rects ont bougé).
		markTarget();
		if (typeof requestAnimationFrame === 'function') scrollFrame = requestAnimationFrame(autoScroll);
	};

	// Watchdog : JAMAIS de drop automatique — annulation visible seulement.
	const watchdogExpired = () => {
		watchdogTimer = null;
		if (!drag?.activated) return;
		console.warn('[queue-reorder] watchdog');
		cancel();
		onCancel?.('watchdog');
	};
	const armWatchdog = () => {
		if (!Number.isFinite(watchdogMs) || watchdogMs <= 0 || typeof setTimeout !== 'function') return;
		if (watchdogTimer) clearTimeout(watchdogTimer);
		watchdogTimer = setTimeout(watchdogExpired, watchdogMs);
	};

	const activate = () => {
		holdTimer = null;
		// Rangée détachée pendant l'attente : rien ne s'active.
		if (!row.isConnected) { cancel(); return; }
		drag = { ...drag, activated: true };
		row.classList.add('queue-reorder-dragging');
		if (drag.id !== undefined) {
			// TACTILE seulement : fin du geste capturée au document — la
			// capture traite AVANT la bulle de la rangée et neutralise drag
			// (jamais de double drop) ; retirées dans cancel() — aucune
			// écoute globale permanente. La souris a déjà setPointerCapture.
			addDocumentListener('touchend', event => {
				if (!drag?.activated) return;
				const touch = [...(event.changedTouches || [])].find(t => t.identifier === drag.id);
				// Fin d'un AUTRE doigt : ignorée, le drag reste actif.
				if (!touch) return;
				drop(touch.clientY);
			});
			addDocumentListener('touchcancel', event => {
				if (!drag?.activated) return;
				// touchcancel d'un AUTRE doigt : ignoré (changedTouches fait
				// foi ; sans information fiable, annulation par prudence).
				// TouchList réel : PAS un Array — itérable seulement.
				const touches = Array.from(event?.changedTouches || []);
				if (touches.length > 0
					&& !touches.some(t => t.identifier === drag.id)) return;
				const wasActive = Boolean(drag?.activated);
				cancel();
				if (wasActive) {
					console.warn('[queue-reorder] touchcancel');
					onCancel?.('touchcancel');
				}
			});
			// Page cachée pendant le geste : aucun touchend ne viendra.
			addDocumentListener('visibilitychange', () => {
				if (!drag?.activated || globalThis.document?.hidden !== true) return;
				console.warn('[queue-reorder] hidden');
				cancel();
				onCancel?.('watchdog');
			});
			armWatchdog();
		}
		if (typeof requestAnimationFrame === 'function') scrollFrame = requestAnimationFrame(autoScroll);
		markTarget();
	};

	const updateDragOffset = () => {
		// Offset ancré au doigt, compensation du scrollTop incluse.
		row.style.setProperty('--reorder-offset',
			`${drag.currentY - drag.startY + (drag.scrollCompensation || 0)}px`);
	};

	const moveDrag = clientY => {
		drag.currentY = clientY;
		// Activité : le watchdog est réarmé (tactile seulement).
		if (drag.id !== undefined) armWatchdog();
		updateDragOffset();
		markTarget();
	};

	const drop = (clientY = null) => {
		if (!drag?.activated) { cancel(); return; }
		if (!row.isConnected) {
			// Rangée détruite pendant le drag (rendu concurrent) : drop
			// perdu — signalé, jamais silencieux (UX 4).
			cancel();
			console.warn('[queue-reorder] lost-row');
			onCancel?.('lost-row');
			return;
		}
		// Captures AVANT cancel : cancel remet drag à null.
		const { fromIndex: from, snapshot } = drag;
		// Destination actualisée avec la position finale du pointeur.
		if (clientY != null) drag.currentY = clientY;
		const to = destinationIndex();
		cancel();
		suppressClickUntil = Date.now() + 500;
		if (from === to) {
			// No-op observable : le geste a été activé mais la destination
			// est la position d'origine — jamais silencieux.
			console.warn('[queue-reorder] no-move', { from, to });
			onCancel?.('no-move');
			return;
		}
		if (onDrop) onDrop({ from, to, snapshot });
	};

	// --- Tactile (scroll natif préservé avant activation) ---
	row.addEventListener('touchstart', event => {
		if (event.touches.length !== 1) { cancel(); return; }
		const touch = event.touches[0];
		// Le drag tactile part de la POIGNÉE explicite : touch-action:none y
		// est fixé avant le contact (efficace — MDN/Chrome), le reste de la
		// rangée garde le scroll natif vertical intégral.
		if (!event.target.closest('.queue-reorder-handle')) return;
		// Le hold exige une rangée toujours rattachée et ÉLIGIBLE (« En
		// cours » : présentes dans les 20 prochains seulement).
		if (!row.isConnected || !isEligible()) return;
		drag = { startX: touch.clientX, startY: touch.clientY, currentY: touch.clientY,
			activated: false, fromIndex: findIndex(), id: touch.identifier,
			snapshot: snapshotOf?.() ?? [] };
		holdTimer = setTimeout(() => {
			// Rangée détachée pendant l'attente : rien.
			if (!row.isConnected) { cancel(); return; }
			activate();
		}, HOLD_MS);
	}, { passive: true });
	row.addEventListener('touchmove', event => {
		// Multi-touch : le hold/drag est annulé immédiatement ; APRÈS
		// activation c'est un abandon de drag → signalé (pré-hold muet).
		if (event.touches.length !== 1) {
			const wasActive = Boolean(drag?.activated);
			cancel();
			if (wasActive) {
				console.warn('[queue-reorder] multi-touch');
				onCancel?.('touchcancel');
			}
			return;
		}
		if (!drag) { cancel(); return; }
		if (!row.isConnected) {
			// Rangée détruite pendant le drag : abandon signalé.
			const wasActive = Boolean(drag.activated);
			cancel();
			if (wasActive) {
				console.warn('[queue-reorder] lost-row');
				onCancel?.('lost-row');
			}
			return;
		}
		const touch = [...event.touches].find(t => t.identifier === drag.id);
		if (!touch) return;
		if (!drag.activated) {
			// Déplacé (X ou Y) avant le seuil : ce n'est pas un appui long.
			if (Math.abs(touch.clientX - drag.startX) > THRESHOLD
				|| Math.abs(touch.clientY - drag.startY) > THRESHOLD) {
				cancel();
			}
			return;
		}
		// Seulement APRÈS activation : le scroll natif s'arrête pour le drag.
		event.preventDefault();
		moveDrag(touch.clientY);
	}, { passive: false });
	row.addEventListener('touchend', event => {
		if (!drag) return;
		const touch = [...event.changedTouches].find(t => t.identifier === drag.id);
		if (touch) { drop(touch.clientY); return; }
		// Touchend sans la touche du drag : interruption observable si le
		// geste était actif (jamais pendant le pré-hold / scroll ordinaire).
		const wasActive = Boolean(drag?.activated);
		cancel();
		if (wasActive) {
			console.warn('[queue-reorder] touchend-mismatch');
			onCancel?.('touchend-mismatch');
		}
	});
	row.addEventListener('touchcancel', () => {
		// Le navigateur a repris le geste (Chrome Android le fait parfois
		// après l'activation) : signalé visiblement, jamais silencieux.
		const wasActive = Boolean(drag?.activated);
		cancel();
		if (wasActive) {
			console.warn('[queue-reorder] touchcancel');
			onCancel?.('touchcancel');
		}
	});

	// --- Souris (pointer) : appui long sur la rangée entière (poignée
	// incluse — c'est un bouton, elle serait sinon exclue) ---
	const mouseEligible = event => event.pointerType !== 'touch'
		&& event.isPrimary && event.button === 0
		&& (event.target.closest('.queue-reorder-handle')
			|| !event.target.closest('button, input, a, [data-soundcloud-artist-url], [data-track-artist]'));
	row.addEventListener('pointerdown', event => {
		if (!mouseEligible(event)) return;
		if (!row.isConnected || !isEligible()) return;
		drag = { startX: event.clientX, startY: event.clientY, currentY: event.clientY,
			activated: false, fromIndex: findIndex(), pointerId: event.pointerId,
			snapshot: snapshotOf?.() ?? [] };
		holdTimer = setTimeout(() => {
			if (!row.isConnected) { cancel(); return; }
			activate();
		}, HOLD_MS);
		// Capture dès le départ : le drag continue même hors de la rangée.
		try { row.setPointerCapture(event.pointerId); } catch { /* déjà capturé */ }
	});
	row.addEventListener('pointermove', event => {
		if (!drag || event.pointerType === 'touch' || drag.pointerId !== event.pointerId) return;
		if (!row.isConnected) {
			// Rangée détruite pendant le drag : abandon signalé.
			const wasActive = Boolean(drag.activated);
			cancel();
			if (wasActive) {
				console.warn('[queue-reorder] lost-row');
				onCancel?.('lost-row');
			}
			return;
		}
		if (!drag.activated) {
			if (Math.abs(event.clientX - drag.startX) > THRESHOLD
				|| Math.abs(event.clientY - drag.startY) > THRESHOLD) {
				cancel();
			}
			return;
		}
		moveDrag(event.clientY);
	});
	row.addEventListener('pointerup', event => {
		if (!drag || event.pointerType === 'touch' || drag.pointerId !== event.pointerId) return;
		drop(event.clientY);
	});
	// Perte de capture : TACTILE ignoré — la WebView libère la capture au
	// pointerup AVANT le touchend (pointerup tactile ignoré, puis capture
	// perdue, puis touchend) : annuler ici perdrait le drop, la fin tactile
	// passe par touchend/touchcancel (+ capture documentaire + watchdog).
	// Souris : protection conservée (jamais un drop ambigu) ; un autre
	// pointeur est ignoré quand l'information existe.
	row.addEventListener('lostpointercapture', event => {
		if (drag?.id !== undefined) return;
		if (!drag?.activated) return;
		if (event?.pointerId !== undefined && event.pointerId !== drag.pointerId) return;
		cancel();
		console.warn('[queue-reorder] lost-capture');
		onCancel?.('lost-capture');
	});
	row.addEventListener('pointercancel', () => {
		const wasActive = Boolean(drag?.activated);
		cancel();
		if (wasActive) {
			console.warn('[queue-reorder] pointercancel');
			onCancel?.('pointercancel');
		}
	});
	// Accès clavier raisonnable : Alt+↑/↓ (y compris depuis la poignée
	// focalisée, mais jamais depuis un autre bouton/lien) demande le
	// réordonnancement — AUCUN déplacement DOM optimiste, la réponse serveur
	// re-rend la liste.
	row.addEventListener('keydown', event => {
		if (!event.altKey) return;
		if (!event.target.closest('.queue-reorder-handle')
			&& event.target.closest('button, input, a')) return;
		if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
		const from = findIndex();
		// Rangée non participante (« En cours » hors des 20 prochains) : rien.
		if (from < 0) return;
		const to = event.key === 'ArrowUp' ? from - 1 : from + 1;
		if (to < 0 || to >= rows().length) return;
		event.preventDefault();
		onDrop?.({ from, to, snapshot: snapshotOf?.() ?? [] });
	});
	return cancel;
}

export function bindQueueSwipe(row, trackId) {
    row.classList.add('queue-swipe-row');
    row.title = 'Glisser vers la droite pour lire ensuite';
    let gesture = null;
    let suppressClickUntil = 0;
    const reset = () => {
        gesture = null;
        row.classList.remove('is-swiping', 'swipe-ready');
        row.style.removeProperty('--swipe-offset');
    };
    row.addEventListener('dragstart', event => event.preventDefault());
    row.addEventListener('click', event => {
        if (Date.now() < suppressClickUntil) {
            event.preventDefault();
            event.stopImmediatePropagation();
        }
    }, true);
    row.addEventListener('pointerdown', event => {
        if (!event.isPrimary || event.button !== 0 || event.target.closest('button, input, a')) return;
        // Mobile, pointeur TACTILE seulement : un départ dans la bande de
        // bord gauche appartient au geste de retour — la rangée ne démarre
        // pas son propre swipe (souris/stylo : comportement inchangé).
        if (event.pointerType === 'touch'
            && typeof matchMedia === 'function' && matchMedia('(max-width: 768px)').matches
            && event.clientX <= SWIPE_BACK_EDGE_PX) return;
        suppressClickUntil = 0;
        gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, distance: 0, dragging: false };
    });
    row.addEventListener('pointermove', event => {
        if (!gesture || gesture.id !== event.pointerId) return;
        const dx = event.clientX - gesture.x;
        const dy = event.clientY - gesture.y;
        if (!gesture.dragging) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) < 12) return;
            suppressClickUntil = Date.now() + 500;
            if (dx < 0 || Math.abs(dy) > dx / 1.4) return reset();
            gesture.dragging = true;
            row.setPointerCapture(event.pointerId);
            row.classList.add('is-swiping');
        }
        event.preventDefault();
        gesture.distance = Math.max(0, dx);
        row.style.setProperty('--swipe-offset', `${Math.min(gesture.distance, 110)}px`);
        row.classList.toggle('swipe-ready', gesture.distance >= 72);
    });
    row.addEventListener('pointerup', event => {
        if (!gesture || gesture.id !== event.pointerId) return;
        const enqueue = gesture.dragging && gesture.distance >= 72;
        if (gesture.dragging) suppressClickUntil = Date.now() + 500;
        reset();
        if (row.hasPointerCapture(event.pointerId)) row.releasePointerCapture(event.pointerId);
        if (enqueue) void this.enqueueNextSong(trackId);
    });
    row.addEventListener('pointercancel', reset);
    row.addEventListener('lostpointercapture', event => {
        // Touch initially captures the child under the finger. Its release
        // bubbles here when we transfer capture to the whole row.
        if (event.target === row) reset();
    });
}

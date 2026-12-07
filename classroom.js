/* ============================================================================
 * KLASSENZIMMER (ES5-kompatibel für iOS 10+ & Android)
 *
 * Zwei Aufgabentypen:
 *  - Puzzle:   Stellung + Lösung. Wird komplett im Browser geprüft (kein
 *              Tageslimit, keine Elo). Bei "Matt in 1/2" zählt jeder Zug, der
 *              ebenfalls zum Matt führt.
 *  - Szenario: z. B. "Fang den König". Wird als normale Partie mit lesson_id
 *              gespielt (Tageslimit gilt wie immer), aber ohne Elo-Wertung.
 *
 * Server-Funktionen (siehe supabase_klassenzimmer.sql):
 *  rpc_lesson_list, rpc_lesson_save, rpc_lesson_archive, rpc_lesson_record,
 *  rpc_lesson_start_game, rpc_lesson_finish_game
 *
 * Benutzt aus app.js: state, callRpc, Chess, PIECE_SVGS, escapeHtml,
 *  findPlayer, isBotPlayer, resolveBotDbName, formatDisplayName,
 *  showView, syncLobby, openGame, switchLobbyTab, sendPushToOpponent.
 * ============================================================================ */
var Classroom = (function () {
    var FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    var MATE_SEARCH_MAX = 2; // Alternativ-Lösungen nur bis "Matt in 2" suchen (alte iPhones!)

    var TEMPLATES = [
        { label: '2 Türme', fen: '8/8/8/4k3/8/8/8/R3K2R w - - 0 1', title: 'Fang den König: 2 Türme' },
        { label: 'Dame', fen: '8/8/8/4k3/8/8/8/3QK3 w - - 0 1', title: 'Fang den König: Dame' },
        { label: '1 Turm', fen: '8/8/8/4k3/8/8/8/R3K3 w - - 0 1', title: 'Fang den König: 1 Turm' },
        { label: 'Grundstellung', fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', title: '' },
        { label: 'Leer', fen: '4k3/8/8/8/8/8/8/4K3 w - - 0 1', title: '' }
    ];

    var cls = {
        lessons: [],
        progress: [],
        loaded: false,
        setupMissing: false,
        loading: false
    };

    // Aktuelles Puzzle
    var pz = null;
    // Aktueller Editor
    var ed = null;

    /* ------------------------------------------------------------------
     * Hilfsfunktionen
     * ------------------------------------------------------------------ */
    function byId(id) { return document.getElementById(id); }

    function getLesson(id) {
        for (var i = 0; i < cls.lessons.length; i++) {
            if (cls.lessons[i].id === id) return cls.lessons[i];
        }
        return null;
    }

    function getProgress(lessonId, player) {
        for (var i = 0; i < cls.progress.length; i++) {
            var p = cls.progress[i];
            if (p.lesson_id === lessonId && p.player === player) return p;
        }
        return null;
    }

    function isForMe(lesson) {
        var list = lesson.assigned_to;
        if (list && list.length) {
            for (var i = 0; i < list.length; i++) {
                if (list[i] === state.userName) return true;
            }
            return false;
        }
        // "Für alle": der Ersteller selbst bekommt seine eigene Aufgabe nicht als offen angezeigt
        return lesson.created_by !== state.userName;
    }

    function sideToMove(fen) {
        var parts = String(fen || '').split(' ');
        return parts[1] === 'b' ? 'b' : 'w';
    }

    function colorName(c) { return c === 'b' ? 'Schwarz' : 'Weiß'; }

    function splitSolution(sol) {
        var t = String(sol || '').trim();
        return t ? t.split(/\s+/) : [];
    }

    function uciOf(move) {
        return move.from + move.to + (move.promotion ? move.promotion : '');
    }

    function moveFromUci(chess, uci) {
        if (!uci || uci.length < 4) return null;
        return chess.move({
            from: uci.substring(0, 2),
            to: uci.substring(2, 4),
            promotion: uci.length > 4 ? uci.charAt(4) : 'q'
        });
    }

    /* Matt-in-N einer Puzzle-Lösung (null = kein Matt-Puzzle) */
    function mateInOf(lesson) {
        var moves = splitSolution(lesson.solution);
        if (!moves.length) return null;
        var c = new Chess(lesson.fen);
        for (var i = 0; i < moves.length; i++) {
            if (!moveFromUci(c, moves[i])) return null;
        }
        if (!c.in_checkmate()) return null;
        return Math.ceil(moves.length / 2);
    }

    /* Kann die Seite am Zug in höchstens n eigenen Zügen erzwungen mattsetzen? */
    function forcedMate(chess, n) {
        var moves = chess.moves({ verbose: true });
        for (var i = 0; i < moves.length; i++) {
            chess.move(moves[i]);
            var ok = false;
            if (chess.in_checkmate()) {
                ok = true;
            } else if (n > 1 && !chess.game_over()) {
                ok = true;
                var replies = chess.moves({ verbose: true });
                for (var j = 0; j < replies.length && ok; j++) {
                    chess.move(replies[j]);
                    if (!forcedMate(chess, n - 1)) ok = false;
                    chess.undo();
                }
            }
            chess.undo();
            if (ok) return true;
        }
        return false;
    }

    /* Gegner ist am Zug: Führt JEDE Antwort zu einem erzwungenen Matt in n? */
    function allRepliesMate(chess, n) {
        var replies = chess.moves({ verbose: true });
        if (!replies.length) return false;
        for (var j = 0; j < replies.length; j++) {
            chess.move(replies[j]);
            var ok = forcedMate(chess, n);
            chess.undo();
            if (!ok) return false;
        }
        return true;
    }

    /* Prüft eine Stellung aus dem Editor. Gibt Fehlertext oder '' zurück. */
    function validatePosition(fen) {
        var c = new Chess();
        if (!c.load(fen)) return 'Diese Stellung ist ungültig.';
        var kings = { w: 0, b: 0 };
        for (var r = 1; r <= 8; r++) {
            for (var f = 0; f < 8; f++) {
                var p = c.get(FILES[f] + r);
                if (!p) continue;
                if (p.type === 'k') kings[p.color]++;
                if (p.type === 'p' && (r === 1 || r === 8)) return 'Bauern dürfen nicht auf der 1. oder 8. Reihe stehen.';
            }
        }
        if (kings.w !== 1 || kings.b !== 1) return 'Jede Seite braucht genau einen König.';
        // Die Seite, die NICHT am Zug ist, darf nicht im Schach stehen
        var parts = fen.split(' ');
        parts[1] = parts[1] === 'w' ? 'b' : 'w';
        var other = new Chess();
        if (other.load(parts.join(' ')) && other.in_check()) {
            return colorName(parts[1]) + ' steht im Schach, obwohl ' + colorName(sideToMove(fen)) + ' am Zug ist.';
        }
        if (c.game_over()) return 'In dieser Stellung ist das Spiel schon vorbei.';
        return '';
    }

    function renderMiniBoard(el, chess, opts) {
        // opts: { bottom: 'w'|'b', onClick: fn(sq), selected, highlight: {sq:cls}, lastUci }
        el.innerHTML = '';
        var bottom = opts.bottom || 'w';
        var legal = {};
        if (opts.selected && opts.showLegal !== false) {
            var ms = chess.moves({ square: opts.selected, verbose: true });
            for (var m = 0; m < ms.length; m++) legal[ms[m].to] = ms[m].captured ? 'capture' : 'move';
        }
        var inCheck = chess.in_check();
        var turn = chess.turn();
        for (var r = 0; r < 8; r++) {
            for (var c = 0; c < 8; c++) {
                var rank = (bottom === 'w') ? (8 - r) : (r + 1);
                var fi = (bottom === 'w') ? c : (7 - c);
                var sq = FILES[fi] + rank;
                var d = document.createElement('div');
                d.className = 'square ' + (((r + c) % 2 === 0) ? 'sq-light' : 'sq-dark');
                d.setAttribute('data-sq', sq);
                if (opts.selected === sq) d.classList.add('sq-selected');
                else if (opts.lastUci && (opts.lastUci.substring(0, 2) === sq || opts.lastUci.substring(2, 4) === sq)) d.classList.add('sq-last-move');
                if (opts.highlight && opts.highlight[sq]) d.classList.add(opts.highlight[sq]);

                var piece = chess.get(sq);
                if (inCheck && piece && piece.type === 'k' && piece.color === turn) d.classList.add('sq-in-check');

                if (c === 0) {
                    var rs = document.createElement('span');
                    rs.className = 'coord-rank';
                    rs.textContent = rank;
                    d.appendChild(rs);
                }
                if (r === 7) {
                    var fs = document.createElement('span');
                    fs.className = 'coord-file';
                    fs.textContent = FILES[fi];
                    d.appendChild(fs);
                }
                if (piece) {
                    var holder = document.createElement('div');
                    holder.innerHTML = PIECE_SVGS[piece.color + piece.type];
                    d.appendChild(holder.firstChild);
                }
                if (legal[sq] === 'move') {
                    var dot = document.createElement('div');
                    dot.className = 'legal-dot';
                    d.appendChild(dot);
                } else if (legal[sq] === 'capture') {
                    var ring = document.createElement('div');
                    ring.className = 'legal-capture';
                    d.appendChild(ring);
                }
                if (opts.onClick) {
                    d.onclick = function () { opts.onClick(this.getAttribute('data-sq')); };
                }
                el.appendChild(d);
            }
        }
    }

    /* Zwei-Tipp-Steuerung wie auf dem Spielbrett. Gibt den gespielten Zug zurück oder null. */
    function handleTap(chess, holder, sq, allowedColor) {
        if (!holder.selected) {
            var p = chess.get(sq);
            if (p && p.color === chess.turn() && (!allowedColor || p.color === allowedColor)) holder.selected = sq;
            return null;
        }
        if (holder.selected === sq) { holder.selected = null; return null; }
        var mv = chess.move({ from: holder.selected, to: sq, promotion: 'q' });
        if (mv) { holder.selected = null; return mv; }
        var clicked = chess.get(sq);
        holder.selected = (clicked && clicked.color === chess.turn()) ? sq : null;
        return null;
    }

    function rpcError(err) {
        if (!err) return '';
        if (/rpc_lesson|function|Could not find/i.test(err)) {
            return 'Das Klassenzimmer ist in der Datenbank noch nicht eingerichtet (SQL-Skript fehlt).';
        }
        return err;
    }

    /* ------------------------------------------------------------------
     * Laden & Liste im Reiter
     * ------------------------------------------------------------------ */
    function refresh(callback) {
        if (!state.password || cls.loading) { if (callback) callback(); return; }
        cls.loading = true;
        callRpc('rpc_lesson_list', { pw: state.password, p_player: state.userName }, function (err, data) {
            cls.loading = false;
            if (err) {
                cls.setupMissing = true;
            } else {
                cls.setupMissing = false;
                cls.loaded = true;
                cls.lessons = (data && data.lessons) || [];
                cls.progress = (data && data.progress) || [];
            }
            renderList();
            if (callback) callback();
        });
    }

    function findLessonGame(lessonId, attacker) {
        for (var i = 0; i < state.games.length; i++) {
            var g = state.games[i];
            if (g.lesson_id !== lessonId || g.status !== 'active') continue;
            var att = (sideToMove(g.start_fen) === 'w') ? g.white_player : g.black_player;
            if (att === attacker) return g;
        }
        return null;
    }

    function describeLesson(l) {
        if (l.kind === 'puzzle') {
            var n = mateInOf(l);
            var who = colorName(sideToMove(l.fen)) + ' zieht';
            return (n ? 'Matt in ' + n : 'Finde den besten Zug') + ' · ' + who;
        }
        var txt = 'König mattsetzen';
        if (l.defender) txt += ' · gegen ' + formatDisplayName(l.defender);
        if (l.max_moves) txt += ' · max. ' + l.max_moves + ' Züge';
        return txt;
    }

    function progressSummary(l) {
        var parts = [];
        for (var i = 0; i < cls.progress.length; i++) {
            var p = cls.progress[i];
            if (p.lesson_id !== l.id) continue;
            if (p.solved) {
                parts.push('✓ ' + p.player + (p.mistakes ? ' (' + p.mistakes + ' Fehler)' : ''));
            } else {
                parts.push('… ' + p.player + ' (' + p.tries + ' Versuch' + (p.tries === 1 ? '' : 'e') + ')');
            }
        }
        return parts.length ? parts.join(' · ') : 'Noch niemand hat es versucht.';
    }

    function lessonRow(l, mode) {
        var div = document.createElement('div');
        div.className = 'game-item lesson-item' + (mode === 'done' ? ' lesson-done' : '');
        var icon = l.kind === 'puzzle' ? '🧩' : '👑';
        var sub = describeLesson(l);
        var status = '';
        var cta = 'Los →';

        if (mode !== 'mine') {
            var prog = getProgress(l.id, state.userName);
            var running = l.kind === 'scenario' ? findLessonGame(l.id, state.userName) : null;
            if (running) {
                status = (running.turn === sideToMove(running.start_fen)) ? 'Läuft · du bist am Zug' : 'Läuft · warte auf Gegenzug';
                cta = 'Weiter →';
            } else if (prog && prog.solved) {
                status = '✓ Geschafft';
                cta = 'Nochmal';
            } else if (prog && prog.tries) {
                status = prog.tries + ' Versuch' + (prog.tries === 1 ? '' : 'e') + ' bisher';
            }
        } else {
            status = progressSummary(l);
            cta = 'Bearbeiten';
        }

        div.innerHTML =
            '<div class="lesson-text">' +
            '<strong>' + icon + ' ' + escapeHtml(l.title) + '</strong><br>' +
            '<small>' + escapeHtml(sub) + '</small>' +
            (status ? '<br><small class="lesson-status">' + escapeHtml(status) + '</small>' : '') +
            '</div>' +
            '<span class="lesson-cta">' + cta + '</span>';

        div.onclick = function () {
            if (mode === 'mine') openEditor(l);
            else startLesson(l);
        };
        return div;
    }

    function renderList() {
        var openEl = byId('list-lessons-open');
        if (!openEl) return;
        var doneEl = byId('list-lessons-done');
        var mineEl = byId('list-lessons-mine');
        var hintEl = byId('classroom-setup-hint');

        openEl.innerHTML = '';
        doneEl.innerHTML = '';
        mineEl.innerHTML = '';

        if (cls.setupMissing) {
            hintEl.textContent = 'Das Klassenzimmer ist noch nicht eingerichtet. Der Admin muss einmal das SQL-Skript „supabase_klassenzimmer.sql“ in Supabase ausführen.';
            hintEl.classList.remove('hidden');
        } else {
            hintEl.classList.add('hidden');
        }

        var nOpen = 0, nDone = 0, nMine = 0;
        for (var i = 0; i < cls.lessons.length; i++) {
            var l = cls.lessons[i];
            if (l.created_by === state.userName) {
                mineEl.appendChild(lessonRow(l, 'mine'));
                nMine++;
            }
            if (!isForMe(l)) continue;
            var prog = getProgress(l.id, state.userName);
            if (prog && prog.solved) {
                doneEl.appendChild(lessonRow(l, 'done'));
                nDone++;
            } else {
                openEl.appendChild(lessonRow(l, 'open'));
                nOpen++;
            }
        }

        if (!nOpen) openEl.innerHTML = '<p class="hint">' + (cls.loaded ? 'Alles erledigt! 🎉' : 'Lade Aufgaben…') + '</p>';
        byId('lessons-done-block').classList.toggle('hidden', nDone === 0);
        byId('lessons-mine-block').classList.toggle('hidden', nMine === 0);

        var badge = byId('classroom-badge');
        if (badge) {
            badge.textContent = String(nOpen);
            badge.classList.toggle('hidden', nOpen === 0);
        }
    }

    function startLesson(l) {
        if (l.kind === 'puzzle') {
            openPuzzle(l);
        } else {
            startScenario(l);
        }
    }

    /* ------------------------------------------------------------------
     * Puzzle lösen
     * ------------------------------------------------------------------ */
    function openPuzzle(l) {
        pz = {
            lesson: l,
            chess: new Chess(l.fen),
            solver: sideToMove(l.fen),
            solution: splitSolution(l.solution),
            mateIn: mateInOf(l),
            ply: 0,             // Index in der Lösung, der als nächstes dran ist
            mistakes: 0,
            mistakesReported: 0,
            finished: false,
            showedSolution: false,
            busy: false,
            selected: null,
            lastUci: '',
            tipSq: null
        };
        byId('lesson-title').textContent = l.title;
        var hintEl = byId('lesson-hint');
        hintEl.classList.add('hidden');
        hintEl.textContent = '';
        setPuzzleBanner(pz.mateIn
            ? colorName(pz.solver) + ' setzt matt in ' + pz.mateIn + (pz.mateIn === 1 ? ' Zug.' : ' Zügen.')
            : colorName(pz.solver) + ' zieht. Finde den besten Zug!', '');
        updatePuzzleButtons();
        showView('view-lesson');
        renderPuzzle();
    }

    function setPuzzleBanner(text, color) {
        var b = byId('lesson-banner');
        b.className = 'turn-banner' + (color ? ' ' + color : '');
        b.textContent = text;
    }

    function updatePuzzleButtons() {
        byId('btn-lesson-tip').disabled = !pz || pz.finished;
        byId('btn-lesson-solution').disabled = !pz || pz.finished;
    }

    function renderPuzzle() {
        var hl = {};
        if (pz.tipSq) hl[pz.tipSq] = 'sq-tip';
        renderMiniBoard(byId('lesson-board'), pz.chess, {
            bottom: pz.solver,
            selected: pz.selected,
            lastUci: pz.lastUci,
            highlight: hl,
            onClick: onPuzzleTap
        });
    }

    function onPuzzleTap(sq) {
        if (!pz || pz.finished || pz.busy) return;
        if (pz.chess.turn() !== pz.solver) return;
        var mv = handleTap(pz.chess, pz, sq, pz.solver);
        if (mv) checkPuzzleMove(mv);
        renderPuzzle();
    }

    function remainingSolverMoves() {
        return Math.ceil((pz.solution.length - pz.ply) / 2);
    }

    function checkPuzzleMove(mv) {
        var uci = uciOf(mv);
        var expected = pz.solution[pz.ply] || '';
        var correct = (uci === expected) || (expected.length === 4 && uci === expected + 'q');

        if (!correct && pz.chess.in_checkmate()) correct = true;
        if (!correct && pz.mateIn) {
            var rest = remainingSolverMoves() - 1;
            if (rest >= 1 && rest <= MATE_SEARCH_MAX - 1 && !pz.chess.game_over()) {
                correct = allRepliesMate(pz.chess, rest);
            }
        }

        pz.tipSq = null;
        if (!correct) {
            pz.chess.undo();
            pz.mistakes++;
            setPuzzleBanner('Nicht ganz. Versuch es nochmal!', 'orange');
            if (pz.mistakes === 1) reportPuzzle(false);
            return;
        }

        pz.lastUci = uci;
        // Weicht der Zug von der gespeicherten Lösung ab, gilt ab jetzt nur noch "Matt setzen"
        if (uci !== expected) pz.solution = pz.solution.slice(0, pz.ply).concat([uci]).concat(pz.mateIn ? fillerLine(pz.chess) : []);
        pz.ply++;

        if (pz.chess.in_checkmate() || pz.ply >= pz.solution.length) {
            puzzleSolved();
            return;
        }

        setPuzzleBanner('Richtig! Warte auf die Antwort…', 'green');
        pz.busy = true;
        setTimeout(function () {
            if (!pz) return;
            var reply = pz.solution[pz.ply];
            var mvR = reply ? moveFromUci(pz.chess, reply) : null;
            if (!mvR) {
                // Gespeicherte Antwort passt nicht mehr: irgendeinen legalen Zug spielen
                var all = pz.chess.moves({ verbose: true });
                mvR = all.length ? pz.chess.move(all[0]) : null;
            }
            pz.busy = false;
            if (!mvR) { puzzleSolved(); return; }
            pz.lastUci = uciOf(mvR);
            pz.ply++;
            setPuzzleBanner('Richtig! Und jetzt?', 'green');
            renderPuzzle();
        }, 550);
    }

    /* Platzhalter-Lösung, wenn eine Alternativ-Lösung gespielt wurde: wir kennen
       die weiteren Züge nicht, also gibt es pro übrigem Zug einen Platzhalter. */
    function fillerLine(chess) {
        var rest = remainingSolverMoves() - 1;
        var out = [];
        for (var i = 0; i < rest * 2; i++) out.push('?');
        return out;
    }

    function puzzleSolved() {
        pz.finished = true;
        pz.selected = null;
        if (pz.showedSolution) {
            setPuzzleBanner('So geht die Lösung. Probier es später nochmal selbst!', 'blue');
        } else {
            setPuzzleBanner(pz.mistakes ? '🎉 Gelöst! (' + pz.mistakes + ' Fehlversuch' + (pz.mistakes === 1 ? ')' : 'e)') : '🎉 Perfekt gelöst!', 'green');
            reportPuzzle(true);
        }
        updatePuzzleButtons();
        renderPuzzle();
    }

    function reportPuzzle(solved) {
        var newMistakes = pz.mistakes - pz.mistakesReported;
        pz.mistakesReported = pz.mistakes;
        callRpc('rpc_lesson_record', {
            pw: state.password,
            p_lesson_id: pz.lesson.id,
            p_player: state.userName,
            p_solved: solved,
            p_mistakes: newMistakes,
            p_new_try: !solved || pz.mistakes === 0
        }, function () {
            refresh();
        });
    }

    function puzzleTip() {
        if (!pz || pz.finished) return;
        var hintEl = byId('lesson-hint');
        if (pz.lesson.hint) {
            hintEl.textContent = '💡 ' + pz.lesson.hint;
            hintEl.classList.remove('hidden');
        }
        var expected = pz.solution[pz.ply];
        if (expected && expected !== '?') {
            pz.tipSq = expected.substring(0, 2);
            if (!pz.lesson.hint) setPuzzleBanner('Tipp: Mit der markierten Figur geht es los.', 'blue');
        }
        renderPuzzle();
    }

    function puzzleShowSolution() {
        if (!pz || pz.finished || pz.busy) return;
        pz.showedSolution = true;
        pz.chess = new Chess(pz.lesson.fen);
        pz.solution = splitSolution(pz.lesson.solution);
        pz.ply = 0;
        pz.busy = true;
        pz.selected = null;
        setPuzzleBanner('Lösung wird gezeigt…', 'blue');
        renderPuzzle();
        var step = function () {
            if (!pz) return;
            if (pz.ply >= pz.solution.length) { pz.busy = false; puzzleSolved(); return; }
            var mv = moveFromUci(pz.chess, pz.solution[pz.ply]);
            pz.ply++;
            if (mv) pz.lastUci = uciOf(mv);
            renderPuzzle();
            setTimeout(step, 900);
        };
        setTimeout(step, 700);
    }

    function puzzleRetry() {
        if (!pz) return;
        openPuzzle(pz.lesson);
    }

    /* ------------------------------------------------------------------
     * Szenario starten ("Fang den König")
     * ------------------------------------------------------------------ */
    function startScenario(l) {
        var running = findLessonGame(l.id, state.userName);
        if (running) { openGame(running.id); return; }

        if (l.defender && l.defender !== state.userName) {
            createScenarioGame(l, l.defender);
            return;
        }
        openDefenderPicker(l);
    }

    function openDefenderPicker(l) {
        var box = byId('lesson-defender-list');
        box.innerHTML = '';
        var names = [];
        for (var i = 0; i < state.players.length; i++) {
            var p = state.players[i];
            if (p.is_bot || p.name === state.userName || p.name === BOT_DISPLAY_NAME) continue;
            names.push(p.name);
        }
        var addBtn = function (label, dbName) {
            var b = document.createElement('button');
            b.className = 'btn opp-btn';
            b.textContent = label;
            b.onclick = function () {
                byId('modal-lesson-defender').classList.add('hidden');
                createScenarioGame(l, dbName);
            };
            box.appendChild(b);
        };
        addBtn('🤖 ' + BOT_DISPLAY_NAME, resolveBotDbName());
        for (var n = 0; n < names.length; n++) addBtn('👤 ' + names[n], names[n]);
        byId('lbl-defender-title').textContent = l.title;
        byId('modal-lesson-defender').classList.remove('hidden');
    }

    function createScenarioGame(l, defender) {
        callRpc('rpc_lesson_start_game', {
            pw: state.password,
            p_lesson_id: l.id,
            p_player: state.userName,
            p_defender: defender
        }, function (err, game) {
            if (err) { alert(rpcError(err)); return; }
            if (!isBotPlayer(defender)) {
                sendPushToOpponent(defender, state.userName + ' hat die Aufgabe „' + l.title + '“ gegen dich gestartet', game.id);
            }
            syncLobby(function () { openGame(game.id); });
        });
    }

    /* ------------------------------------------------------------------
     * Hooks für Klassenzimmer-Partien in app.js
     * ------------------------------------------------------------------ */

    /* Nach einem Zug in einer Klassenzimmer-Partie: Ist die Aufgabe vorbei?
       Gibt null zurück, wenn es weitergeht, sonst { success, reason }. */
    function checkGameEnd(game, chessAfter) {
        if (!game || !game.lesson_id) return null;
        var attacker = sideToMove(game.start_fen);
        var lesson = getLesson(game.lesson_id);

        if (chessAfter.in_checkmate()) {
            var mated = chessAfter.turn();
            if (mated !== attacker) return { success: true, reason: 'Schachmatt! Aufgabe geschafft.' };
            return { success: false, reason: 'Der Angreifer wurde mattgesetzt.' };
        }
        if (chessAfter.in_stalemate()) return { success: false, reason: 'Patt! Der König kann nicht mehr ziehen, steht aber nicht im Schach.' };
        if (chessAfter.insufficient_material()) return { success: false, reason: 'Zu wenig Material zum Mattsetzen.' };
        if (chessAfter.in_threefold_repetition()) return { success: false, reason: 'Dreifache Stellungswiederholung.' };
        if (chessAfter.in_draw()) return { success: false, reason: '50-Züge-Regel.' };

        var max = lesson ? lesson.max_moves : null;
        var justMoved = chessAfter.turn() === 'w' ? 'b' : 'w';
        if (max && justMoved === attacker) {
            var plies = (game.move_count || 0) + 1;
            var attackerMoves = Math.ceil(plies / 2);
            if (attackerMoves >= max) return { success: false, reason: 'Zuglimit erreicht (' + max + (max === 1 ? ' Zug' : ' Züge') + ').' };
        }
        return null;
    }

    function finishGame(gameId, end, callback) {
        callRpc('rpc_lesson_finish_game', {
            pw: state.password,
            p_game_id: gameId,
            p_player: state.userName,
            p_success: !!end.success,
            p_reason: end.reason || ''
        }, function (err) {
            if (err) alert(rpcError(err));
            refresh();
            if (callback) callback();
        });
    }

    function abortCurrentGame() {
        var g = state.currentGame;
        if (!g || !g.lesson_id || g.status !== 'active') return;
        if (!confirm('Aufgabe wirklich abbrechen? Du kannst sie danach neu starten.')) return;
        finishGame(g.id, { success: false, reason: 'Aufgabe abgebrochen' }, function () {
            syncLobby(function () { showView('view-lobby'); switchLobbyTab('tab-classroom'); });
        });
    }

    function setupGameUI(g) {
        var goalEl = byId('lesson-goal-banner');
        var drawBtn = byId('btn-offer-draw');
        if (!g || !g.lesson_id) {
            goalEl.classList.add('hidden');
            drawBtn.classList.remove('hidden');
            return;
        }
        var lesson = getLesson(g.lesson_id);
        var attacker = sideToMove(g.start_fen);
        var attackerName = formatDisplayName(attacker === 'w' ? g.white_player : g.black_player);
        var txt = '🎓 ' + (lesson ? lesson.title : 'Klassenzimmer') + ': ' + attackerName + ' soll mattsetzen';
        if (lesson && lesson.max_moves) txt += ' (max. ' + lesson.max_moves + ' Züge)';
        txt += '. Ohne Elo-Wertung.';
        goalEl.textContent = txt;
        goalEl.classList.remove('hidden');
        drawBtn.classList.add('hidden');
        if (g.status === 'active') byId('btn-resign-abort').textContent = '✕ Aufgabe abbrechen';
    }

    function decorateGameRow(div, g) {
        if (!g.lesson_id) return;
        var lesson = getLesson(g.lesson_id);
        var strong = div.querySelector('strong');
        if (strong) strong.textContent = '🎓 ' + (lesson ? lesson.title : 'Aufgabe') + ' · ' + strong.textContent;
    }

    /* ------------------------------------------------------------------
     * Aufgaben-Editor (nur mit Admin-Passwort speicherbar)
     * ------------------------------------------------------------------ */
    function openEditor(lesson) {
        var l = lesson || null;
        ed = {
            id: l ? l.id : null,
            kind: l ? l.kind : 'puzzle',
            chess: new Chess(l ? l.fen : TEMPLATES[4].fen),
            startFen: l ? l.fen : TEMPLATES[4].fen,
            tool: 'wq',
            recording: false,
            recChess: null,
            solution: l ? splitSolution(l.solution) : [],
            selected: null
        };
        byId('inp-lesson-title').value = l ? l.title : '';
        byId('inp-lesson-hint').value = l ? (l.hint || '') : '';
        byId('inp-lesson-max').value = (l && l.max_moves) ? String(l.max_moves) : '';
        byId('inp-lesson-fen').value = ed.startFen;
        byId('inp-lesson-admin-pw').value = sessionStorage.getItem('fc_admin_pw') || '';
        byId('btn-lesson-delete').classList.toggle('hidden', !l);
        byId('lesson-edit-heading').textContent = l ? 'Aufgabe bearbeiten' : 'Neue Aufgabe';
        setEditorMsg('', false);

        fillDefenderSelect(l ? l.defender : '');
        fillAssignees(l ? l.assigned_to : null);
        renderTemplates();
        renderPalette();
        setKind(ed.kind);
        showView('view-lesson-edit');
        renderEditor();
    }

    function fillDefenderSelect(current) {
        var sel = byId('sel-lesson-defender');
        sel.innerHTML = '';
        var opts = [['', 'Schüler wählt selbst'], [resolveBotDbName(), '🤖 ' + BOT_DISPLAY_NAME]];
        for (var i = 0; i < state.players.length; i++) {
            var p = state.players[i];
            if (p.is_bot || p.name === BOT_DISPLAY_NAME) continue;
            opts.push([p.name, '👤 ' + p.name]);
        }
        for (var o = 0; o < opts.length; o++) {
            var op = document.createElement('option');
            op.value = opts[o][0];
            op.textContent = opts[o][1];
            if ((current || '') === opts[o][0]) op.selected = true;
            sel.appendChild(op);
        }
    }

    function fillAssignees(list) {
        var box = byId('lesson-assignees');
        box.innerHTML = '';
        var all = !list || !list.length;
        byId('chk-lesson-all').checked = all;
        for (var i = 0; i < state.players.length; i++) {
            var p = state.players[i];
            if (p.is_bot || p.name === BOT_DISPLAY_NAME) continue;
            var lbl = document.createElement('label');
            lbl.className = 'toggle-item';
            var checked = false;
            if (list) for (var j = 0; j < list.length; j++) if (list[j] === p.name) checked = true;
            lbl.innerHTML = '<input type="checkbox" class="chk-assignee" value="' + escapeHtml(p.name) + '"' + (checked ? ' checked' : '') + '> <span>' + escapeHtml(p.name) + '</span>';
            box.appendChild(lbl);
        }
        box.classList.toggle('hidden', all);
    }

    function renderTemplates() {
        var box = byId('lesson-templates');
        box.innerHTML = '';
        for (var i = 0; i < TEMPLATES.length; i++) {
            var b = document.createElement('button');
            b.className = 'btn btn-secondary btn-small';
            b.textContent = TEMPLATES[i].label;
            b.setAttribute('data-idx', String(i));
            b.onclick = function () {
                var t = TEMPLATES[parseInt(this.getAttribute('data-idx'), 10)];
                setStartFen(t.fen);
                if (t.title && !byId('inp-lesson-title').value) byId('inp-lesson-title').value = t.title;
                if (t.title) setKind('scenario');
            };
            box.appendChild(b);
        }
    }

    function renderPalette() {
        var box = byId('lesson-palette');
        box.innerHTML = '';
        var tools = ['wk', 'wq', 'wr', 'wb', 'wn', 'wp', 'x', 'bk', 'bq', 'br', 'bb', 'bn', 'bp'];
        for (var i = 0; i < tools.length; i++) {
            var b = document.createElement('button');
            b.className = 'palette-btn' + (ed.tool === tools[i] ? ' active' : '');
            b.setAttribute('data-tool', tools[i]);
            if (tools[i] === 'x') b.textContent = '🧽';
            else b.innerHTML = PIECE_SVGS[tools[i]];
            b.title = tools[i] === 'x' ? 'Figur entfernen' : '';
            b.onclick = function () {
                ed.tool = this.getAttribute('data-tool');
                renderPalette();
            };
            box.appendChild(b);
        }
    }

    function setKind(kind) {
        ed.kind = kind;
        byId('btn-kind-puzzle').classList.toggle('active', kind === 'puzzle');
        byId('btn-kind-scenario').classList.toggle('active', kind === 'scenario');
        byId('lesson-puzzle-box').classList.toggle('hidden', kind !== 'puzzle');
        byId('lesson-scenario-box').classList.toggle('hidden', kind !== 'scenario');
        if (kind !== 'puzzle' && ed.recording) stopRecording();
        renderEditor();
    }

    function setStartFen(fen) {
        var c = new Chess();
        if (!c.load(fen)) { setEditorMsg('Diese FEN kann ich nicht lesen.', true); return; }
        if (ed.recording) stopRecording();
        ed.chess = c;
        ed.startFen = fen;
        ed.solution = [];
        byId('inp-lesson-fen').value = fen;
        setEditorMsg('', false);
        renderEditor();
    }

    /* Baut aus dem bearbeiteten Brett eine FEN (Rochaderechte entfallen) */
    function boardToFen(chess, turn) {
        var rows = [];
        for (var r = 8; r >= 1; r--) {
            var row = '', empty = 0;
            for (var f = 0; f < 8; f++) {
                var p = chess.get(FILES[f] + r);
                if (!p) { empty++; continue; }
                if (empty) { row += empty; empty = 0; }
                row += p.color === 'w' ? p.type.toUpperCase() : p.type;
            }
            if (empty) row += empty;
            rows.push(row);
        }
        return rows.join('/') + ' ' + turn + ' - - 0 1';
    }

    function onEditorTap(sq) {
        if (ed.recording) {
            var mv = handleTap(ed.recChess, ed, sq, null);
            if (mv) ed.solution.push(uciOf(mv));
            renderEditor();
            return;
        }
        // Figuren setzen: chess.js 0.10.3 kann put/remove auch in "unmöglichen" Stellungen
        var current = ed.chess.get(sq);
        if (ed.tool === 'x' || (current && (current.color + current.type) === ed.tool)) {
            ed.chess.remove(sq);
        } else {
            if (ed.tool.charAt(1) === 'k') {
                // Pro Farbe nur ein König: alten König entfernen
                for (var r = 1; r <= 8; r++) for (var f = 0; f < 8; f++) {
                    var s = FILES[f] + r, p = ed.chess.get(s);
                    if (p && p.type === 'k' && p.color === ed.tool.charAt(0)) ed.chess.remove(s);
                }
            }
            ed.chess.remove(sq);
            ed.chess.put({ type: ed.tool.charAt(1), color: ed.tool.charAt(0) }, sq);
        }
        ed.startFen = boardToFen(ed.chess, sideToMove(ed.startFen));
        ed.solution = [];
        byId('inp-lesson-fen').value = ed.startFen;
        renderEditor();
    }

    function setEditorTurn(turn) {
        if (ed.recording) stopRecording();
        var parts = ed.startFen.split(' ');
        parts[1] = turn;
        ed.startFen = parts.join(' ');
        ed.chess = new Chess();
        ed.chess.load(ed.startFen);
        ed.solution = [];
        byId('inp-lesson-fen').value = ed.startFen;
        renderEditor();
    }

    function startRecording() {
        var err = validatePosition(ed.startFen);
        if (err) { setEditorMsg(err, true); return; }
        ed.recording = true;
        ed.recChess = new Chess(ed.startFen);
        ed.solution = [];
        ed.selected = null;
        setEditorMsg('', false);
        renderEditor();
    }

    function stopRecording() {
        ed.recording = false;
        ed.recChess = null;
        ed.selected = null;
        renderEditor();
    }

    function undoRecording() {
        if (!ed.recording || !ed.solution.length) return;
        ed.recChess.undo();
        ed.solution.pop();
        renderEditor();
    }

    function solutionText() {
        if (!ed.solution.length) return 'Noch keine Lösung aufgenommen.';
        var c = new Chess(ed.startFen);
        var out = [];
        for (var i = 0; i < ed.solution.length; i++) {
            var mv = moveFromUci(c, ed.solution[i]);
            out.push(mv ? mv.san : ed.solution[i]);
        }
        var txt = out.join('  ');
        if (c.in_checkmate()) txt += '  → Matt in ' + Math.ceil(ed.solution.length / 2);
        return txt;
    }

    function renderEditor() {
        if (!ed) return;
        var showChess = ed.recording ? ed.recChess : ed.chess;
        renderMiniBoard(byId('lesson-edit-board'), showChess, {
            bottom: sideToMove(ed.startFen),
            selected: ed.recording ? ed.selected : null,
            onClick: onEditorTap
        });
        var turn = sideToMove(ed.startFen);
        byId('btn-turn-w').classList.toggle('active', turn === 'w');
        byId('btn-turn-b').classList.toggle('active', turn === 'b');
        byId('lesson-palette').classList.toggle('hidden', ed.recording);
        byId('lesson-templates').classList.toggle('hidden', ed.recording);
        byId('lesson-solution-text').textContent = solutionText();
        byId('btn-lesson-rec').textContent = ed.recording ? '✓ Aufnahme fertig' : (ed.solution.length ? '● Neu aufnehmen' : '● Lösung vorspielen');
        byId('btn-lesson-rec-undo').classList.toggle('hidden', !ed.recording);
        byId('lesson-rec-hint').classList.toggle('hidden', !ed.recording);
    }

    function setEditorMsg(text, isError) {
        var el = byId('lesson-edit-msg');
        el.textContent = text;
        el.className = 'admin-msg ' + (isError ? 'err' : 'ok');
        el.classList.toggle('hidden', !text);
    }

    function saveEditor() {
        if (ed.recording) stopRecording();
        var title = byId('inp-lesson-title').value.trim();
        var adminPw = byId('inp-lesson-admin-pw').value;
        if (!title) { setEditorMsg('Bitte gib der Aufgabe einen Titel.', true); return; }
        var err = validatePosition(ed.startFen);
        if (err) { setEditorMsg(err, true); return; }
        if (ed.kind === 'puzzle' && !ed.solution.length) { setEditorMsg('Bitte spiele die Lösung einmal vor („● Lösung vorspielen“).', true); return; }
        if (!adminPw) { setEditorMsg('Bitte gib das Admin-Passwort ein.', true); return; }

        var maxMoves = parseInt(byId('inp-lesson-max').value, 10);
        if (isNaN(maxMoves) || maxMoves < 1) maxMoves = null;

        var assigned = null;
        if (!byId('chk-lesson-all').checked) {
            assigned = [];
            var boxes = document.querySelectorAll('.chk-assignee');
            for (var i = 0; i < boxes.length; i++) if (boxes[i].checked) assigned.push(boxes[i].value);
            if (!assigned.length) { setEditorMsg('Wähle mindestens eine Person aus oder „Alle“.', true); return; }
        }

        var btn = byId('btn-lesson-save');
        btn.disabled = true;
        callRpc('rpc_lesson_save', {
            pw: state.password,
            p_admin_pw: adminPw,
            p_player: state.userName,
            p_id: ed.id,
            p_title: title,
            p_kind: ed.kind,
            p_fen: ed.startFen,
            p_solution: ed.kind === 'puzzle' ? ed.solution.join(' ') : '',
            p_max_moves: ed.kind === 'scenario' ? maxMoves : null,
            p_defender: ed.kind === 'scenario' ? (byId('sel-lesson-defender').value || null) : null,
            p_hint: byId('inp-lesson-hint').value.trim(),
            p_assigned_to: assigned
        }, function (err2) {
            btn.disabled = false;
            if (err2) { setEditorMsg(rpcError(err2), true); return; }
            try { sessionStorage.setItem('fc_admin_pw', adminPw); } catch (e) {}
            refresh(function () {
                showView('view-lobby');
                switchLobbyTab('tab-classroom');
            });
        });
    }

    function deleteEditorLesson() {
        if (!ed || !ed.id) return;
        var adminPw = byId('inp-lesson-admin-pw').value;
        if (!adminPw) { setEditorMsg('Bitte gib das Admin-Passwort ein.', true); return; }
        if (!confirm('Aufgabe wirklich löschen? Der Fortschritt aller Schüler geht dabei verloren.')) return;
        callRpc('rpc_lesson_archive', { pw: state.password, p_admin_pw: adminPw, p_id: ed.id }, function (err) {
            if (err) { setEditorMsg(rpcError(err), true); return; }
            refresh(function () {
                showView('view-lobby');
                switchLobbyTab('tab-classroom');
            });
        });
    }

    /* ------------------------------------------------------------------
     * Event-Listener
     * ------------------------------------------------------------------ */
    function backToClassroom() {
        pz = null;
        ed = null;
        showView('view-lobby');
        switchLobbyTab('tab-classroom');
    }

    function bind() {
        byId('btn-lesson-new').onclick = function () { openEditor(null); };
        byId('btn-lesson-back').onclick = backToClassroom;
        byId('btn-lesson-tip').onclick = puzzleTip;
        byId('btn-lesson-retry').onclick = puzzleRetry;
        byId('btn-lesson-solution').onclick = puzzleShowSolution;

        byId('btn-lesson-edit-back').onclick = backToClassroom;
        byId('btn-kind-puzzle').onclick = function () { setKind('puzzle'); };
        byId('btn-kind-scenario').onclick = function () { setKind('scenario'); };
        byId('btn-turn-w').onclick = function () { setEditorTurn('w'); };
        byId('btn-turn-b').onclick = function () { setEditorTurn('b'); };
        byId('btn-lesson-rec').onclick = function () { if (ed.recording) stopRecording(); else startRecording(); };
        byId('btn-lesson-rec-undo').onclick = undoRecording;
        byId('btn-lesson-fen-apply').onclick = function () { setStartFen(byId('inp-lesson-fen').value.trim()); };
        byId('chk-lesson-all').onchange = function () {
            byId('lesson-assignees').classList.toggle('hidden', this.checked);
        };
        byId('btn-lesson-save').onclick = saveEditor;
        byId('btn-lesson-delete').onclick = deleteEditorLesson;
        byId('btn-close-defender').onclick = function () { byId('modal-lesson-defender').classList.add('hidden'); };
    }

    document.addEventListener('DOMContentLoaded', bind);

    return {
        refresh: refresh,
        renderList: renderList,
        checkGameEnd: checkGameEnd,
        finishGame: finishGame,
        abortCurrentGame: abortCurrentGame,
        setupGameUI: setupGameUI,
        decorateGameRow: decorateGameRow,
        // für Tests
        _validatePosition: validatePosition,
        _mateInOf: mateInOf,
        _forcedMate: forcedMate,
        _allRepliesMate: allRepliesMate
    };
})();

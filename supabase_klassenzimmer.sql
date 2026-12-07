-- ============================================================================
-- SUPABASE UPDATE-SKRIPT: KLASSENZIMMER (Puzzles & "Fang den König")
-- Einmal komplett im Supabase SQL-Editor einfügen und mit "Run" ausführen.
-- Das Skript ändert KEINE bestehenden Funktionen. Es legt nur neue Tabellen,
-- zwei neue Spalten in "games" und neue rpc_lesson_* Funktionen an.
-- Mehrfaches Ausführen ist unschädlich.
-- ============================================================================

-- 1. Tabellen -----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS lessons (
    id          SERIAL PRIMARY KEY,
    title       TEXT NOT NULL,
    kind        TEXT NOT NULL CHECK (kind IN ('puzzle', 'scenario')),
    fen         TEXT NOT NULL,
    solution    TEXT NOT NULL DEFAULT '',   -- Puzzle: UCI-Züge, z. B. "a2a7 g8f8 b1b8"
    max_moves   INTEGER,                    -- Szenario: höchstens so viele eigene Züge (NULL = egal)
    defender    TEXT,                       -- Szenario: fester Verteidiger (NULL = Schüler wählt)
    hint        TEXT NOT NULL DEFAULT '',
    assigned_to TEXT[],                     -- NULL = für alle
    created_by  TEXT NOT NULL DEFAULT '',
    archived    BOOLEAN NOT NULL DEFAULT FALSE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS lesson_progress (
    lesson_id  INTEGER NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
    player     TEXT NOT NULL,
    solved     BOOLEAN NOT NULL DEFAULT FALSE,
    tries      INTEGER NOT NULL DEFAULT 0,
    mistakes   INTEGER NOT NULL DEFAULT 0,
    solved_at  TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (lesson_id, player)
);

-- Direkter Zugriff nur über die Funktionen unten (wie bei den anderen Tabellen)
ALTER TABLE lessons ENABLE ROW LEVEL SECURITY;
ALTER TABLE lesson_progress ENABLE ROW LEVEL SECURITY;

-- Klassenzimmer-Partien sind normale Partien mit Verweis auf die Aufgabe
ALTER TABLE games ADD COLUMN IF NOT EXISTS lesson_id INTEGER REFERENCES lessons(id);
ALTER TABLE games ADD COLUMN IF NOT EXISTS start_fen TEXT;


-- 2. Admin-Prüfung --------------------------------------------------------------
-- Nutzt genau dieselbe Prüfung wie die Admin-Einstellungen (rpc_admin_action),
-- damit das Admin-Passwort nur an einer Stelle gepflegt wird: Eine unbekannte
-- Aktion wird erst NACH der Passwortprüfung abgelehnt.
CREATE OR REPLACE FUNCTION classroom_check_admin(pw TEXT, p_admin_pw TEXT)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    BEGIN
        PERFORM rpc_admin_action(pw, p_admin_pw, 'classroom_check');
    EXCEPTION WHEN OTHERS THEN
        IF SQLERRM LIKE 'Unbekannte Admin-Aktion%' THEN
            RETURN; -- Passwort war richtig
        END IF;
        RAISE;
    END;
END;
$$;


-- 3. Aufgaben + Fortschritt laden ---------------------------------------------
CREATE OR REPLACE FUNCTION rpc_lesson_list(pw TEXT, p_player TEXT)
RETURNS JSON LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_lessons JSON;
    v_progress JSON;
BEGIN
    PERFORM check_pw(pw);

    SELECT COALESCE(json_agg(l ORDER BY l.created_at, l.id), '[]'::json) INTO v_lessons
    FROM (
        SELECT id, title, kind, fen, solution, max_moves, defender, hint,
               assigned_to, created_by, created_at
        FROM lessons WHERE NOT archived
    ) l;

    SELECT COALESCE(json_agg(p), '[]'::json) INTO v_progress
    FROM (
        SELECT lp.lesson_id, lp.player, lp.solved, lp.tries, lp.mistakes, lp.solved_at
        FROM lesson_progress lp JOIN lessons l ON l.id = lp.lesson_id
        WHERE NOT l.archived
    ) p;

    RETURN json_build_object('lessons', v_lessons, 'progress', v_progress);
END;
$$;


-- 4. Aufgabe anlegen / ändern (nur Admin) -------------------------------------
CREATE OR REPLACE FUNCTION rpc_lesson_save(
    pw TEXT, p_admin_pw TEXT, p_player TEXT, p_id INTEGER,
    p_title TEXT, p_kind TEXT, p_fen TEXT, p_solution TEXT,
    p_max_moves INTEGER, p_defender TEXT, p_hint TEXT, p_assigned_to TEXT[])
RETURNS JSON LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_lesson lessons%ROWTYPE;
BEGIN
    PERFORM check_pw(pw);
    PERFORM classroom_check_admin(pw, p_admin_pw);

    IF COALESCE(TRIM(p_title), '') = '' THEN
        RAISE EXCEPTION 'Bitte gib der Aufgabe einen Titel.';
    END IF;
    IF p_kind = 'puzzle' AND COALESCE(TRIM(p_solution), '') = '' THEN
        RAISE EXCEPTION 'Ein Puzzle braucht eine Lösung.';
    END IF;

    IF p_id IS NULL THEN
        INSERT INTO lessons (title, kind, fen, solution, max_moves, defender, hint, assigned_to, created_by)
        VALUES (TRIM(p_title), p_kind, p_fen, COALESCE(p_solution, ''), p_max_moves,
                NULLIF(p_defender, ''), COALESCE(p_hint, ''), p_assigned_to, TRIM(p_player))
        RETURNING * INTO v_lesson;
    ELSE
        UPDATE lessons SET
            title = TRIM(p_title), kind = p_kind, fen = p_fen, solution = COALESCE(p_solution, ''),
            max_moves = p_max_moves, defender = NULLIF(p_defender, ''), hint = COALESCE(p_hint, ''),
            assigned_to = p_assigned_to, updated_at = NOW()
        WHERE id = p_id
        RETURNING * INTO v_lesson;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Aufgabe nicht gefunden.';
        END IF;
    END IF;

    RETURN row_to_json(v_lesson);
END;
$$;


-- 5. Aufgabe löschen (nur Admin; wird nur ausgeblendet) -----------------------
CREATE OR REPLACE FUNCTION rpc_lesson_archive(pw TEXT, p_admin_pw TEXT, p_id INTEGER)
RETURNS JSON LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
    PERFORM check_pw(pw);
    PERFORM classroom_check_admin(pw, p_admin_pw);
    UPDATE lessons SET archived = TRUE, updated_at = NOW() WHERE id = p_id;
    RETURN json_build_object('ok', true);
END;
$$;


-- 6. Puzzle-Ergebnis speichern -------------------------------------------------
CREATE OR REPLACE FUNCTION rpc_lesson_record(
    pw TEXT, p_lesson_id INTEGER, p_player TEXT, p_solved BOOLEAN,
    p_mistakes INTEGER, p_new_try BOOLEAN)
RETURNS JSON LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_row lesson_progress%ROWTYPE;
BEGIN
    PERFORM check_pw(pw);

    INSERT INTO lesson_progress (lesson_id, player, solved, tries, mistakes, solved_at)
    VALUES (p_lesson_id, TRIM(p_player), p_solved, 1, GREATEST(COALESCE(p_mistakes, 0), 0),
            CASE WHEN p_solved THEN NOW() END)
    ON CONFLICT (lesson_id, player) DO UPDATE SET
        solved    = lesson_progress.solved OR EXCLUDED.solved,
        tries     = lesson_progress.tries + CASE WHEN p_new_try THEN 1 ELSE 0 END,
        mistakes  = lesson_progress.mistakes + EXCLUDED.mistakes,
        solved_at = COALESCE(lesson_progress.solved_at, EXCLUDED.solved_at),
        updated_at = NOW()
    RETURNING * INTO v_row;

    RETURN row_to_json(v_row);
END;
$$;


-- 7. Szenario-Partie starten ------------------------------------------------------
-- Wer laut Stellung am Zug ist, greift an (= p_player). Tageslimit gilt wie immer,
-- weil die Züge über das normale rpc_make_move laufen.
CREATE OR REPLACE FUNCTION rpc_lesson_start_game(pw TEXT, p_lesson_id INTEGER, p_player TEXT, p_defender TEXT)
RETURNS JSON LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_lesson lessons%ROWTYPE;
    v_game games%ROWTYPE;
    v_turn CHAR(1);
BEGIN
    PERFORM check_pw(pw);

    SELECT * INTO v_lesson FROM lessons WHERE id = p_lesson_id AND NOT archived;
    IF NOT FOUND OR v_lesson.kind <> 'scenario' THEN
        RAISE EXCEPTION 'Diese Aufgabe gibt es nicht (mehr).';
    END IF;
    IF COALESCE(TRIM(p_defender), '') = '' OR TRIM(p_defender) = TRIM(p_player) THEN
        RAISE EXCEPTION 'Bitte wähle jemand anderen als Verteidiger.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM players WHERE name = TRIM(p_defender)) THEN
        RAISE EXCEPTION 'Verteidiger % ist nicht bekannt.', p_defender;
    END IF;

    v_turn := CASE WHEN split_part(v_lesson.fen, ' ', 2) = 'b' THEN 'b' ELSE 'w' END;

    -- Läuft die Aufgabe für diesen Spieler schon? Dann diese Partie zurückgeben.
    SELECT * INTO v_game FROM games
    WHERE lesson_id = p_lesson_id AND status = 'active'
      AND ((v_turn = 'w' AND white_player = TRIM(p_player)) OR (v_turn = 'b' AND black_player = TRIM(p_player)))
    LIMIT 1;
    IF FOUND THEN
        RETURN row_to_json(v_game);
    END IF;

    INSERT INTO games (white_player, black_player, fen, turn, lesson_id, start_fen)
    VALUES (
        CASE WHEN v_turn = 'w' THEN TRIM(p_player) ELSE TRIM(p_defender) END,
        CASE WHEN v_turn = 'w' THEN TRIM(p_defender) ELSE TRIM(p_player) END,
        v_lesson.fen, v_turn, p_lesson_id, v_lesson.fen
    )
    RETURNING * INTO v_game;

    RETURN row_to_json(v_game);
END;
$$;


-- 8. Szenario-Partie beenden (ohne Elo) -----------------------------------------
CREATE OR REPLACE FUNCTION rpc_lesson_finish_game(pw TEXT, p_game_id INTEGER, p_player TEXT, p_success BOOLEAN, p_reason TEXT)
RETURNS JSON LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
    v_game games%ROWTYPE;
    v_attacker TEXT;
BEGIN
    PERFORM check_pw(pw);

    SELECT * INTO v_game FROM games WHERE id = p_game_id FOR UPDATE;
    IF NOT FOUND OR v_game.lesson_id IS NULL THEN
        RAISE EXCEPTION 'Das ist keine Klassenzimmer-Partie.';
    END IF;
    IF v_game.status <> 'active' THEN
        RETURN row_to_json(v_game);
    END IF;
    IF TRIM(p_player) NOT IN (v_game.white_player, v_game.black_player) THEN
        RAISE EXCEPTION 'Du bist nicht Teil dieser Partie.';
    END IF;

    v_attacker := CASE WHEN split_part(COALESCE(v_game.start_fen, ''), ' ', 2) = 'b'
                       THEN v_game.black_player ELSE v_game.white_player END;

    UPDATE games SET
        status = CASE WHEN p_success THEN 'lesson_won' ELSE 'lesson_lost' END,
        result_reason = COALESCE(p_reason, ''),
        draw_offered_by = NULL,
        updated_at = NOW()
    WHERE id = p_game_id
    RETURNING * INTO v_game;

    INSERT INTO lesson_progress (lesson_id, player, solved, tries, mistakes, solved_at)
    VALUES (v_game.lesson_id, v_attacker, p_success, 1, 0, CASE WHEN p_success THEN NOW() END)
    ON CONFLICT (lesson_id, player) DO UPDATE SET
        solved    = lesson_progress.solved OR EXCLUDED.solved,
        tries     = lesson_progress.tries + 1,
        solved_at = COALESCE(lesson_progress.solved_at, EXCLUDED.solved_at),
        updated_at = NOW();

    RETURN row_to_json(v_game);
END;
$$;


-- 9. Startpaket: 11 Puzzles + 3 Szenarien (nur beim ersten Ausführen) -------
INSERT INTO lessons (title, kind, fen, solution, max_moves, hint, created_by)
SELECT * FROM (VALUES
    ('Grundreihen-Matt',      'puzzle',   '6k1/5ppp/8/8/8/8/8/R5K1 w - - 0 1', 'a1a8', NULL::INTEGER, 'Die eigenen Bauern sperren den König ein.', 'Klassenzimmer'),
    ('Der Damenkuss',         'puzzle',   'k7/7Q/1K6/8/8/8/8/8 w - - 0 1', 'h7b7', NULL, 'Die Dame braucht Schutz vom König.', 'Klassenzimmer'),
    ('Turm-Treppe',           'puzzle',   'k7/7R/8/8/8/8/8/6RK w - - 0 1', 'g1g8', NULL, 'Ein Turm sperrt die 7. Reihe ab.', 'Klassenzimmer'),
    ('Turm und Springer',     'puzzle',   '7k/R7/5N2/8/8/8/8/6K1 w - - 0 1', 'a7h7', NULL, 'Der Springer kann den Turm decken.', 'Klassenzimmer'),
    ('Ersticktes Matt',       'puzzle',   '6rk/6pp/8/6N1/8/8/8/6K1 w - - 0 1', 'g5f7', NULL, 'Der König ist von eigenen Figuren umzingelt.', 'Klassenzimmer'),
    ('König am Rand',         'puzzle',   '3k4/8/3K4/8/8/8/8/7R w - - 0 1', 'h1h8', NULL, 'Der weiße König hält die Fluchtfelder.', 'Klassenzimmer'),
    ('Schäfermatt',           'puzzle',   'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4', 'h5f7', NULL, 'f7 wird nur vom König gedeckt.', 'Klassenzimmer'),
    ('Narrenmatt (Schwarz)',  'puzzle',   'rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2', 'd8h4', NULL, 'Die Diagonale zum weißen König ist offen.', 'Klassenzimmer'),
    ('Grundreihe (Schwarz)',  'puzzle',   '6k1/5ppp/8/8/8/8/5PPP/1q1R2K1 b - - 0 1', 'b1d1', NULL, 'Auch Weiß hat eine schwache Grundreihe.', 'Klassenzimmer'),
    ('Rasenmäher',            'puzzle',   '6k1/8/8/8/8/8/R7/1R4K1 w - - 0 1', 'a2a7 g8f8 b1b8', NULL, 'Ein Turm sperrt ab, der andere setzt matt.', 'Klassenzimmer'),
    ('Philidors Damenopfer',  'puzzle',   '5r1k/6pp/7N/8/8/1Q6/8/6K1 w - - 0 1', 'b3g8 f8g8 h6f7', NULL, 'Opfere die Dame, damit der Turm das Fluchtfeld zustellt.', 'Klassenzimmer'),
    ('Fang den König: 2 Türme','scenario','8/8/8/4k3/8/8/8/R3K2R w - - 0 1', '', 15, 'Rasenmäher: Ein Turm sperrt eine Reihe, der andere gibt Schach.', 'Klassenzimmer'),
    ('Fang den König: Dame',  'scenario', '8/8/8/4k3/8/8/8/3QK3 w - - 0 1', '', 15, 'Treibe den König mit der Dame an den Rand, dann hilft dein König.', 'Klassenzimmer'),
    ('Fang den König: 1 Turm','scenario', '8/8/8/4k3/8/8/8/R3K3 w - - 0 1', '', 25, 'Der Turm verkleinert die Box, dein König kommt näher.', 'Klassenzimmer')
) AS v(title, kind, fen, solution, max_moves, hint, created_by)
WHERE NOT EXISTS (SELECT 1 FROM lessons WHERE created_by = 'Klassenzimmer');

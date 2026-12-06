"""在同一批未清理代际上执行余弦和词法召回。"""

import re

from sqlalchemy import text

ASCII_TOKEN = re.compile(r"/[a-zA-Z0-9_.-]+(?:/[a-zA-Z0-9_.-]+)*/?|[a-zA-Z0-9][a-zA-Z0-9_-]+")
HAN_RUN = re.compile(r"[\u3400-\u9fff]+")
STOP_WORDS = frozenset({"a", "an", "the", "is", "it", "to", "of", "in", "how", "what", "and", "for", "do", "you"})


def lexical_terms(question: str) -> tuple[list[str], list[str]]:
    """提取带边界的路径和标识符，以及可直接用子串匹配的汉字二元组。"""
    ascii_terms = dict.fromkeys(
        token.lower() for token in ASCII_TOKEN.findall(question) if token.lower() not in STOP_WORDS
    )
    patterns = [
        ("(?<![a-zA-Z0-9_/.-])" if term.startswith("/") else "(?<![a-zA-Z0-9_-])")
        + re.escape(term)
        + ("(?![a-zA-Z0-9_/.-])" if term.startswith("/") else "(?![a-zA-Z0-9_-])")
        for term in list(ascii_terms)[:16]
    ]
    bigrams = dict.fromkeys(
        run[index:index + 2] for run in HAN_RUN.findall(question) for index in range(len(run) - 1)
    )
    return patterns, list(bigrams)[:32]


HYBRID_RETRIEVAL = text("""
    WITH live AS NOT MATERIALIZED (
        SELECT chunk.id, chunk.source_type, chunk.source_id, chunk.change_seq,
               chunk.ordinal, chunk.chunk_text, chunk.embedding
        FROM knowledge_chunk chunk
        JOIN knowledge_source_state state USING (space_key, source_type, source_id)
        WHERE chunk.space_key = :space_key AND chunk.source_type = 1
          AND state.is_active AND chunk.change_seq <= state.change_seq
          AND chunk.cleared_at IS NULL
    ), compatible AS MATERIALIZED (
        SELECT id, embedding FROM live WHERE public.vector_dims(embedding) = :dimensions
    ), distances AS MATERIALIZED (
        SELECT id, embedding OPERATOR(public.<=>) CAST(:vector AS public.vector) AS distance
        FROM compatible
    ), vector_rank AS (
        SELECT id, row_number() OVER (ORDER BY distance, id) AS rank
        FROM distances WHERE distance <= :max_distance
    ), trigram_hits AS (
        SELECT id FROM live WHERE chunk_text OPERATOR(public.%>) :question
    ), lexical_scores AS (
        SELECT live.id, 4 * exact.hits + 0.35 * han.hits
            + greatest(public.similarity(live.chunk_text, :question),
                       public.word_similarity(:question, live.chunk_text)) AS score
        FROM live
        CROSS JOIN LATERAL (
            SELECT count(*) AS hits FROM unnest(CAST(:patterns AS text[])) AS term
            WHERE live.chunk_text ~* term
        ) exact
        CROSS JOIN LATERAL (
            SELECT count(*) AS hits FROM unnest(CAST(:bigrams AS text[])) AS term
            WHERE strpos(live.chunk_text, term) > 0
        ) han
        WHERE exact.hits > 0 OR han.hits > 0 OR live.id IN (SELECT id FROM trigram_hits)
    ), lexical_rank AS (
        SELECT id, row_number() OVER (ORDER BY score DESC, id) AS rank FROM lexical_scores
    ), fused AS MATERIALIZED (
        SELECT live.id, live.source_type, live.source_id, live.change_seq, live.ordinal,
               least(coalesce(v.rank, 2147483647), coalesce(l.rank, 2147483647)) AS leg_rank,
               coalesce(CASE WHEN v.rank <= 20 THEN 1.0 / (60 + v.rank) END, 0)
               + coalesce(CASE WHEN l.rank <= 20 THEN 1.0 / (60 + l.rank) END, 0) AS score,
               coalesce(1.0 / (60 + v.rank), 0) + coalesce(1.0 / (60 + l.rank), 0) AS fallback_score
        FROM vector_rank v FULL JOIN lexical_rank l USING (id)
        JOIN live ON live.id = coalesce(v.id, l.id)
    ), seeds AS (
        SELECT DISTINCT source_type, source_id FROM fused WHERE leg_rank <= 20
    ), candidates AS (
        SELECT fused.*,
               row_number() OVER (PARTITION BY source_type, source_id, change_seq ORDER BY fallback_score DESC, id)
                   AS generation_rank
        FROM fused
        WHERE EXISTS (SELECT 1 FROM seeds
                      WHERE seeds.source_type = fused.source_type AND seeds.source_id = fused.source_id)
    )
    SELECT c.source_type, c.source_id, c.change_seq, c.ordinal, chunk.chunk_text
    FROM candidates c JOIN knowledge_chunk chunk USING (id)
    WHERE c.leg_rank <= 20 OR c.generation_rank <= 6
    ORDER BY c.score DESC, c.fallback_score DESC, c.id
""")

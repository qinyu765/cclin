/**
 * @file 轻量中英文分词与纯 TS BM25 检索引擎（零运行时依赖）。
 *
 * 分词策略：
 *   - Unicode 字母/数字：转小写，按驼峰与下划线拆词
 *   - CJK（Han script）：连续片段输出单字 + 相邻双字 bigram（查询中单字降权，优先短语匹配）
 */

// ─── 中英文分词 ───────────────────────────────────────────────────────────────

/** 判断单个字符是否属于 CJK 表意文字（Han script，含扩展区）。 */
const CJK_CHAR_PATTERN = /^\p{Script=Han}$/u
/** 判断单个字符是否属于 Unicode 字母/数字/下划线。 */
const WORD_CHAR_PATTERN = /^[\p{L}\p{N}_]$/u
/** 查询中 CJK 单字的权重（bigram 保持 1.0，优先短语匹配）。 */
const CJK_UNIGRAM_QUERY_WEIGHT = 0.25

/** 将 Unicode 字母/数字片段按下划线与驼峰拆词并转小写。 */
function splitWordSegment(segment: string): string[] {
    const tokens: string[] = []
    for (const word of segment.split(/_+/)) {
        if (!word) continue
        const withBoundaries = word
            .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
            .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, '$1 $2')
        for (const part of withBoundaries.split(/\s+/)) {
            const lower = part.toLowerCase()
            if (lower) tokens.push(lower)
        }
    }
    return tokens
}

/**
 * 中英文混合分词。
 *
 * - Unicode 字母/数字：小写，驼峰与下划线拆词（如 `UserService` → `user`,`service`；
 *   `parseHTMLDocument` → `parse`,`html`,`document`；`foo_bar` → `foo`,`bar`）
 * - CJK：连续片段输出单字 + 相邻双字 bigram（如 `分层记忆` →
 *   `分`,`层`,`记`,`忆`,`分层`,`层记`,`记忆`）
 * - 标点/空白作为分隔符丢弃
 */
export function tokenizeText(text: string): string[] {
    const tokens: string[] = []
    if (!text) return tokens

    let word = ''
    let cjkRun: string[] = []

    const flushWord = () => {
        if (!word) return
        tokens.push(...splitWordSegment(word))
        word = ''
    }
    const flushCjk = () => {
        if (cjkRun.length === 0) return
        for (const ch of cjkRun) tokens.push(ch)
        for (let i = 0; i + 1 < cjkRun.length; i++) {
            tokens.push(cjkRun[i] + cjkRun[i + 1])
        }
        cjkRun = []
    }

    for (const ch of text) {
        if (CJK_CHAR_PATTERN.test(ch)) {
            flushWord()
            cjkRun.push(ch)
        } else if (WORD_CHAR_PATTERN.test(ch)) {
            flushCjk()
            word += ch
        } else {
            flushCjk()
            flushWord()
        }
    }
    flushCjk()
    flushWord()
    return tokens
}

// ─── BM25 ─────────────────────────────────────────────────────────────────────

/** BM25 参数。 */
export interface BM25Options {
    k1?: number
    b?: number
    limit?: number
}

/**
 * 计算查询词对每个文档的 BM25 分数。
 *
 * 使用标准 BM25（k1=1.5, b=0.75），IDF 使用 `ln(1 + (N-df+0.5)/(df+0.5))`。
 */
export function computeBM25Scores(
    queryTokens: string[],
    documentsTokens: string[][],
    options: Pick<BM25Options, 'k1' | 'b'> = {},
): number[] {
    const k1 = options.k1 ?? 1.5
    const b = options.b ?? 0.75
    const docCount = documentsTokens.length
    if (docCount === 0 || queryTokens.length === 0) {
        return new Array(docCount).fill(0)
    }

    const docTermFreqs: Array<Map<string, number>> = []
    const docLengths: number[] = []
    const docFreq = new Map<string, number>()
    let totalLength = 0

    for (const tokens of documentsTokens) {
        const tf = new Map<string, number>()
        for (const token of tokens) {
            tf.set(token, (tf.get(token) ?? 0) + 1)
        }
        docTermFreqs.push(tf)
        docLengths.push(tokens.length)
        totalLength += tokens.length
        for (const term of tf.keys()) {
            docFreq.set(term, (docFreq.get(term) ?? 0) + 1)
        }
    }

    const avgdl = totalLength / docCount || 1
    const queryFreq = new Map<string, number>()
    for (const token of queryTokens) {
        const weight =
            CJK_CHAR_PATTERN.test(token) ? CJK_UNIGRAM_QUERY_WEIGHT : 1
        queryFreq.set(token, (queryFreq.get(token) ?? 0) + weight)
    }

    const scores = new Array<number>(docCount).fill(0)
    for (let i = 0; i < docCount; i++) {
        const dl = docLengths[i]
        if (dl === 0) continue
        const tfMap = docTermFreqs[i]
        let score = 0
        for (const [term, qtf] of queryFreq) {
            const tf = tfMap.get(term) ?? 0
            if (tf === 0) continue
            const df = docFreq.get(term) ?? 0
            const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5))
            const denom = tf + k1 * (1 - b + (b * dl) / avgdl)
            score += qtf * idf * ((tf * (k1 + 1)) / denom)
        }
        scores[i] = score
    }
    return scores
}

/**
 * 对文档列表执行 BM25 检索，返回按分数降序的命中结果（分数为 0 的不返回）。
 */
export function bm25Rank(
    query: string,
    documents: Array<{ id?: string; text: string }>,
    options: BM25Options = {},
): Array<{ id: string; index: number; score: number }> {
    const queryTokens = tokenizeText(query)
    const docTokens = documents.map((doc) => tokenizeText(doc.text))
    const scores = computeBM25Scores(queryTokens, docTokens, options)

    const hits: Array<{ id: string; index: number; score: number }> = []
    for (let i = 0; i < scores.length; i++) {
        if (scores[i] > 0) {
            hits.push({
                id: documents[i].id ?? String(i),
                index: i,
                score: scores[i],
            })
        }
    }
    hits.sort((a, b) => b.score - a.score || a.index - b.index)
    const limit = options.limit
    if (limit !== undefined && limit > 0) {
        return hits.slice(0, limit)
    }
    return hits
}

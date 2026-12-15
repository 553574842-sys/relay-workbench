import { createHash, randomUUID } from 'node:crypto'
import { conflictsFor, createLifecycle } from './memory-lifecycle.mjs'
import { decisionKey } from './conversation-learning.mjs'
import { compatible, question } from './semantic-memory.mjs'

const types = new Set(['note', 'workflow', 'repair', 'efficiency'])
const normalize = text => text.trim().normalize('NFKC').toLowerCase()
const significant = new Set('查找 查阅 找回 使用 引用 记忆 项目 待办 核对 继续 验证 运行 测试 结果 来源 任务 文件'.split(' '))
const words = new Intl.Segmenter('zh-CN', { granularity: 'word' })
const graphemes = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' })

function hideRetiredText(value, fact) {
  const marker = '[过时或已删除的记忆]'
  const folded = value.normalize('NFKC').toLowerCase()
  if (!folded.includes(fact)) return value
  const pattern = RegExp.escape(fact)
  const wholeLine = fact.length < 8
  const matches = folded.matchAll(new RegExp(wholeLine ? '^([ \\t]*)(' + pattern + ')(?=[ \\t]*$)' : '(' + pattern + ')', 'gmu'))
  let output = value
  let offsets
  for (const match of [...matches].reverse()) {
    const start = match.index + (wholeLine ? match[1].length : 0)
    if (folded.length !== value.length || folded !== value.toLowerCase()) {
      offsets ??= [...graphemes.segment(value)].flatMap(({ segment, index }) =>
        Array(segment.normalize('NFKC').toLowerCase().length).fill(index))
    }
    const from = offsets ? offsets[start] : start
    const to = offsets ? offsets[start + fact.length] ?? value.length : start + fact.length
    output = output.slice(0, from) + marker + output.slice(to)
  }
  return output
}

export function createProjectMemory(db, semantic) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_memory_versions (
      id INTEGER PRIMARY KEY, project INTEGER NOT NULL REFERENCES projects(id),
      entry TEXT NOT NULL, version INTEGER NOT NULL, base INTEGER, merge_target INTEGER,
      text TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, sources TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'candidate', origin TEXT,
      created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, effective TEXT, ended TEXT,
      UNIQUE(project, entry, version), UNIQUE(project, origin)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS project_memory_current ON project_memory_versions(project,entry) WHERE status = 'active';
    CREATE TABLE IF NOT EXISTS conversation_proposals (
      memory INTEGER PRIMARY KEY REFERENCES project_memory_versions(id) ON DELETE CASCADE,
      target TEXT NOT NULL CHECK(target IN ('note','constraint')),
      proof TEXT NOT NULL, constraint_id INTEGER UNIQUE
    );
    CREATE TABLE IF NOT EXISTS memory_todo_revisions (
      todo INTEGER PRIMARY KEY REFERENCES todos(id) ON DELETE CASCADE, revision INTEGER NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS memory_todo_changed
      AFTER UPDATE OF state,evidence ON todos WHEN new.state != old.state OR new.evidence != old.evidence
    BEGIN
      INSERT INTO memory_todo_revisions(todo,revision) VALUES (new.id,1)
      ON CONFLICT(todo) DO UPDATE SET revision = revision + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS project_memory_hide_deleted_todo
      AFTER UPDATE OF state ON todos WHEN new.state = 'deleted' AND old.state != 'deleted'
    BEGIN
      UPDATE project_memory_versions SET status = 'invalidated', ended = CURRENT_TIMESTAMP
      WHERE project = new.project AND status = 'active' AND EXISTS (
        SELECT 1 FROM json_each(sources) WHERE json_extract(value, '$.kind') = 'todo' AND json_extract(value, '$.id') = new.id
      );
    END;
  `)
  const lifecycle = createLifecycle(db)
  const all = db.prepare(`SELECT v.*,l.expires,l.restored_from,r.replacement FROM project_memory_versions v
    LEFT JOIN memory_lifecycle l ON l.memory=v.id LEFT JOIN memory_replacements r ON r.prior=v.id
    WHERE v.project=? ORDER BY v.id DESC`)
  const one = db.prepare('SELECT * FROM project_memory_versions WHERE project = ? AND id = ?')
  const proposal = db.prepare('SELECT target, proof, constraint_id FROM conversation_proposals WHERE memory=?')
  const current = db.prepare("SELECT * FROM project_memory_versions WHERE project = ? AND status = 'active' ORDER BY id DESC")
  const retired = db.prepare("SELECT id,key FROM project_memory_versions WHERE project = ? AND effective IS NOT NULL AND status IN ('superseded','deleted','invalidated','expired') ORDER BY id")
  const runReference = db.prepare("SELECT id,status FROM runs WHERE project = ? AND id = ? AND status != 'running'")
  const todoReference = db.prepare(`SELECT t.id,t.state AS status,coalesce(v.revision,0) AS revision
    FROM todos t LEFT JOIN memory_todo_revisions v ON v.todo=t.id
    WHERE t.project = ? AND t.id = ? AND t.state != 'deleted'`)
  const runContext = db.prepare('SELECT context FROM runs WHERE project = ? AND id = ?')
  const next = db.prepare('SELECT coalesce(max(version),0)+1 AS version FROM project_memory_versions WHERE project = ? AND entry = ?')
  const change = db.prepare("UPDATE project_memory_versions SET status = ?, ended = CURRENT_TIMESTAMP WHERE project = ? AND id = ?")
  const insert = db.prepare(`INSERT INTO project_memory_versions
    (project,entry,version,base,merge_target,text,key,kind,sources,note,origin) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)

  function reference(project, source) {
    if (!Number.isSafeInteger(source?.id)) return false
    if (source.kind === 'run') return runReference.get(project, source.id)
    if (source.kind === 'todo') return todoReference.get(project, source.id)
    return false
  }
  function references(project, input) {
    if (!Array.isArray(input) || input.length > 12 || input.some(source => !reference(project, source))) {
      throw Error('请使用本项目有效的运行或待办编号作为来源。')
    }
    return [...new Map(input.map(({ kind, id }) => [kind + id, { kind, id }])).values()]
  }
  function textValue(text) {
    if (typeof text !== 'string' || !text.trim() || text.length > 1600) throw Error('记忆内容不能为空或超过 1600 字符。')
    return text
  }
  function get(project, id, expected) {
    const item = one.get(project, Number(id))
    if (!item || expected && item.status !== expected) throw Error('找不到此状态的项目记忆。')
    return item
  }
  function draft(project, input) {
    lifecycle.sweep(project)
    if (input.origin && db.prepare('SELECT id FROM project_memory_versions WHERE project = ? AND origin = ?').get(project, input.origin)) return false
    const base = input.base == null ? null : get(project, input.base, 'active')
    const merge = input.merge == null ? null : get(project, input.merge, 'active')
    if (merge && (!base || merge.id === base.id)) throw Error('请选择两条不同的生效记忆。')
    const text = textValue(input.text)
    const key = normalize(text)
    const kind = input.kind || base?.kind || 'note'
    if (!types.has(kind)) throw Error('未知的记忆类型。')
    const added = references(project, input.sources ?? [])
    const inherited = [base, merge].filter(Boolean).flatMap(row => JSON.parse(row.sources)).filter(source => reference(project, source))
    const sources = references(project, [...new Map([...added, ...inherited].map(source => [source.kind + source.id, source])).values()])
    if (kind !== 'note' && !sources.length) throw Error('经验条目需要关联至少一条项目证据。')
    if (!base && db.prepare("SELECT id FROM project_memory_versions WHERE project = ? AND key = ? AND status IN ('active','deleted')").get(project, key)) return false
    if (!base && !input.origin) {
      const equivalent = all.all(project).find(row => row.kind === kind && !row.base && !row.origin && !row.restored_from &&
        row.status === 'candidate' && decisionKey(row.text) === decisionKey(text))
      if (equivalent) {
        const combined = [...new Map([...JSON.parse(equivalent.sources), ...sources].map(s=>[s.kind+s.id,s])).values()]
        references(project,combined)
        db.prepare('UPDATE project_memory_versions SET sources=? WHERE project=? AND id=?').run(JSON.stringify(combined),project,equivalent.id)
        return true
      }
    }
    if (!base && db.prepare("SELECT id FROM project_memory_versions WHERE project=? AND key=? AND status='candidate'").get(project,key)) return false
    const entry = base?.entry || randomUUID()
    const inserted = insert.run(project, entry, next.get(project, entry).version, base?.id ?? null, merge?.id ?? null,
      text, key, kind, JSON.stringify(sources), String(input.note || '').slice(0, 500), input.origin ?? null)
    const proof = [base,merge].filter(Boolean).flatMap(row=>JSON.parse(proposal.get(row.id)?.proof ?? '[]'))
    if (proof.length) db.prepare("INSERT INTO conversation_proposals (memory,target,proof) VALUES (?,'note',?)")
      .run(inserted.lastInsertRowid,JSON.stringify(proof.slice(0,24)))
    return true
  }

  function list(project) {
    lifecycle.sweep(project)
    const rows = all.all(project)
    const active = rows.filter(row => row.status === 'active')
    return rows.map(({ key, sources, ...row }) => {
      const conflicts = conflictsFor({...row,key},active)
      const dialogue = row.status !== 'deleted' && proposal.get(row.id)
      if (row.status === 'deleted') return { id:row.id, entry:row.entry, version:row.version, kind:row.kind, status:row.status, ended:row.ended, text:'',sources:[],conflicts:[] }
      return { ...row, text: row.status === 'deleted' ? '' : row.text, sources: JSON.parse(sources), conflicts,
        ...(dialogue && { dialogue: { ...dialogue, proof: JSON.parse(dialogue.proof) } }) }
    })
  }

  function restore(project,row) {
    if (!['superseded','expired'].includes(row.status) || !row.effective) throw Error('仅能恢复曾经生效、仍有证据的历史版本。')
    references(project,JSON.parse(row.sources))
    const prior = all.all(project).filter(item=>item.entry===row.entry)
    if (prior.some(item=>item.status==='candidate')) throw Error('请先处理同一条记忆的待确认版本。')
    if (prior.some(item=>item.status==='deleted')) throw Error('已删除的记忆不能恢复。')
    const base = prior.find(item=>item.status==='active')
    const created = insert.run(project,row.entry,next.get(project,row.entry).version,base?.id??null,null,
      row.text,row.key,row.kind,row.sources,'恢复自记忆 #' + row.id + ' 的第 ' + row.version + ' 版，确认后生效。',null)
    const id=created.lastInsertRowid
    db.prepare('INSERT INTO memory_lifecycle(memory,restored_from) VALUES(?,?)').run(id,row.id)
    const proof=proposal.get(row.id)
    if(proof) db.prepare("INSERT INTO conversation_proposals(memory,target,proof) VALUES(?,'note',?)").run(id,proof.proof)
  }
  function update(project, data) {
    lifecycle.sweep(project)
    db.exec('BEGIN IMMEDIATE')
    try {
      if (data.action === 'restore') {
        restore(project,get(project,data.id))
      } else if (data.action === 'lifetime') {
        lifecycle.setDays(get(project,data.id,'active'),data.days)
      } else if (data.action === 'create' || data.action === 'revise' || data.action === 'merge') {
        const base = data.action === 'create' ? null : get(project, data.id, 'active')
        if (!draft(project, { text: data.text, kind: data.kind, base: base?.id,
          merge: data.action === 'merge' ? data.target : undefined,
          sources: data.sources })) throw Error('已有相同的记忆。')
      } else if (data.action === 'edit') {
        const row = get(project, data.id, 'candidate')
        const text = textValue(data.text)
        const sources = data.sources == null ? JSON.parse(row.sources) : references(project, data.sources)
        const suggested = proposal.get(row.id)
        if ((row.origin || suggested) && JSON.stringify(sources) !== row.sources) throw Error('自动候选的证据来源不能更改。')
        if (data.target != null) {
          if (!row.origin?.startsWith('conversation:') || !suggested || !['note','constraint'].includes(data.target)) throw Error('候选类型无效。')
          db.prepare('UPDATE conversation_proposals SET target=? WHERE memory=?').run(data.target,row.id)
        }
        db.prepare('UPDATE project_memory_versions SET text = ?, key = ?, sources = ? WHERE project = ? AND id = ?')
          .run(text, normalize(text), JSON.stringify(sources), project, row.id)
      } else if (data.action === 'apply-constraint') {
        const row = get(project, data.id, 'candidate')
        if (proposal.get(row.id)?.target !== 'constraint' || data.expected !== row.text) throw Error('候选约束已变化，请重新核对。')
        references(project, JSON.parse(row.sources))
        const existing = db.prepare('SELECT text FROM project_constraints WHERE project=?').all(project)
        if (existing.some(item => normalize(item.text) === row.key)) throw Error('该约束已存在，请查看项目约束。')
        const added = db.prepare('INSERT INTO project_constraints (project,text) VALUES (?,?)').run(project,row.text)
        db.prepare('UPDATE conversation_proposals SET constraint_id=? WHERE memory=?').run(added.lastInsertRowid,row.id)
        change.run('applied',project,row.id)
      } else if (data.action === 'accept') {
        const row = get(project, data.id, 'candidate')
        if (proposal.get(row.id)?.target === 'constraint') throw Error('请明确确认设为项目约束。')
        if (data.expected != null && data.expected !== row.text) throw Error('候选记忆已变化，请重新核对。')
        references(project, JSON.parse(row.sources))
        if (row.origin?.startsWith('review:') && get(project, row.base, 'active').key === row.key) {
          throw Error('请先编辑复核候选，说明适用范围或修正内容。')
        }
        lifecycle.replace(project,row,current.all(project),data.replace)
        for (const old of [row.base, row.merge_target].filter(Boolean)) {
          get(project, old, 'active')
          change.run('superseded', project, old)
        }
        if (current.all(project).some(item => item.key === row.key)) throw Error('已有相同的生效记忆，请使用合并。')
        db.prepare("UPDATE project_memory_versions SET status = 'active', effective = CURRENT_TIMESTAMP WHERE project = ? AND id = ?")
          .run(project, row.id)
      } else if (data.action === 'reject') {
        change.run('rejected', project, get(project, data.id, 'candidate').id)
      } else if (data.action === 'delete') {
        const row = get(project, data.id, 'active')
        db.prepare("UPDATE project_memory_versions SET status = 'deleted', ended = CURRENT_TIMESTAMP WHERE project = ? AND entry = ?")
          .run(project, row.entry)
      } else {
        throw Error('无效的项目记忆操作。')
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return list(project)
  }

  // Keep the original evidence IDs immutable. Read current states when building the prompt.
  function liveSources(project, row) {
    const sources = []
    for (const source of JSON.parse(row.sources)) {
      const live = reference(project, source)
      if (!live) return null
      sources.push({ kind: source.kind, ...live })
    }
    // Only a short reference travels with a confirmed memory. Raw conversation
    // excerpts and the text before manual editing stay out of automatic recall.
    const data = proposal.get(row.id)
    if (data) for (const proof of JSON.parse(data.proof)) {
      if (proof.session && !sources.some(s => s.kind === 'session' && s.id === proof.shortId))
        sources.push({kind:'session', id:proof.shortId, agent:proof.agent, status:'excerpt'})
    }
    return sources
  }

  function citationLive(project, hit, source) {
    lifecycle.sweep(project)
    const row = one.get(project, hit.id)
    return row?.status === 'active' && row.version === hit.version && row.text === hit.title &&
      Boolean(liveSources(project, row)?.some(item => item.kind === source.kind && item.id === source.id &&
        item.status === source.status && item.revision === source.revision))
  }

  function searchTerms(text) {
    return [...new Set([...words.segment(text)].filter(part =>
      part.isWordLike && part.segment.length >= 2 && !significant.has(part.segment)).map(part => part.segment))]
  }

  function lexical(project, query) {
    lifecycle.sweep(project)
    const text = normalize(query)
    if (!text) return []
    const terms = searchTerms(text)
    const subject = question(text)
    return current.all(project).filter(row => compatible(subject, row.key)).map(row => ({
      row, score: row.key.includes(text) ? 20 : terms.filter(term => row.key.includes(term)).length,
    })).filter(item => item.score).sort((a, b) => b.score - a.score || b.row.id - a.row.id)
      .flatMap(({ row }) => {
        const sources = liveSources(project, row)
        return sources ? [{ kind: 'memory', id: row.id, version: row.version, title: row.text, sources }] : []
      }).slice(0, 5)
  }

  // Await vector work outside the synchronous launch/consent transaction. Never
  // return the captured row: compare the revision and resolve its sources again.
  async function prepare(project, query) {
    if (!semantic || !query || question(query).length < 4 || lexical(project, query).length) return
    const rows = current.all(project).filter(row => liveSources(project, row))
    if (rows.length) await semantic.prepare(project, revision(project), query, rows)
  }

  function recall(project, query) {
    const hits = lexical(project, query)
    if (hits.length || !semantic || !query) return hits
    const id = semantic.match(project, revision(project), query)
    if (!id) return []
    const row = one.get(project, id)
    const sources = row?.status === 'active' && liveSources(project, row)
    return sources ? [{ kind: 'memory', id, version: row.version, title: row.text, sources, match: 'semantic' }] : []
  }

  function explain(project,query,exact=false) {
    const rows=list(project)
    const hits=exact ? [] : recall(project,query)
    const reasons={candidate:'候选尚未确认',deleted:'已删除，禁止引用',superseded:'已被新版本替换',
      expired:'已过期',invalidated:'来源已失效',rejected:'已忽略',applied:'已转为项目约束，单独带入'}
    const text=normalize(query),terms=searchTerms(text)
    const cached=!hits.length && !exact ? semantic?.match(project,revision(project),query) : undefined
    return rows.map(item=>{
      const hit=hits.find(h=>h.id===item.id)
      const entry={id:item.id,selected:Boolean(hit),status:item.status}
      if(item.status!=='active')return {...entry,reason:reasons[item.status] || '未生效'}
      if(exact) return {...entry,reason:'指定了项目记录编号，仅查指定记录'}
      const row=one.get(project,item.id)
      if(!liveSources(project,row))return {...entry,reason:'找不到完整的有效来源'}
      if(hit?.match==='semantic') return {...entry,reason:'语义匹配，通过相似度与候选差距检查'}
      const matched=terms.filter(word=>row.key.includes(word))
      if(hit) return {...entry,reason:row.key.includes(text) ? '完整匹配提问' : '匹配关键词 · '+matched.slice(0,8).join('、')}
      if(!compatible(question(text),row.key))return {...entry,reason:'问题范围与记忆不符'}
      if(hits.length && hits[0].match!=='semantic')return {...entry,reason:matched.length ? '超过前五条匹配结果' : '未匹配到关键词，已有其他直接结果'}
      if(question(query).length<4)return {...entry,reason:'提问过短，未触发语义匹配'}
      return {...entry,reason:cached===undefined?'无可用语义结果，关键词也未命中':
        cached===null?'语义相似度不足或多条结果过于接近':'其他记忆的语义匹配更高'}
    })
  }

  function scrub(project, entries) {
    lifecycle.sweep(project)
    const active = new Set(current.all(project).map(row => row.key))
    const hidden = [...new Set(retired.all(project).filter(row => !active.has(row.key)).map(row => row.key))]
      .sort((a, b) => b.length - a.length)
    if (!hidden.length) return entries
    const clean = value => {
      if (typeof value === 'string') {
        for (const fact of hidden) value = hideRetiredText(value, fact)
        return value
      }
      if (Array.isArray(value)) return value.map(clean)
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, clean(part)]))
      return value
    }
    return clean(entries)
  }
  function revision(project) {
    lifecycle.sweep(project)
    const active = current.all(project).map(row => [row.id, liveSources(project, row)])
    const hidden = retired.all(project).map(row => row.id)
    return active.length || hidden.length ? createHash('sha256').update(JSON.stringify(['sources-v1', active, hidden])).digest('hex') : ''
  }

  // A reply can paraphrase a fact, even without reporting usedMemory. Follow the actual
  // inputs recorded by the workbench, including previous replies passed to another agent.
  const filters = new Map()
  function staleRun(project) {
    const key = revision(project)
    if (!key) return () => false
    const saved = filters.get(project)
    if (saved?.key === key) return saved.check
    const versions = new Map(current.all(project).map(row => [row.id, {
      version: row.version, sources: liveSources(project, row),
    }]))
    const cache = new Map()
    function outdated(hit) {
      const current = versions.get(hit.id)
      if (!current?.sources || current.version !== hit.version || current.sources.length !== hit.sources?.length) return true
      return current.sources.some((source, i) => {
        const prior = hit.sources[i]
        return prior?.kind !== source.kind || prior.id !== source.id || prior.status !== source.status ||
          prior.revision !== source.revision
      })
    }
    function check(id) {
      if (cache.has(id)) return cache.get(id)
      const row = runContext.get(project, id)
      if (!row) return true
      let entries
      try { entries = JSON.parse(row.context || '[]') } catch { return true }
      // Stored contexts are immutable and can only refer to older runs.
      const previous = run => Number.isSafeInteger(run) && run < id && check(run)
      const stale = !Array.isArray(entries) || entries.some(entry =>
        previous(entry.run) || entry.projectHistory?.summaries?.some(summary => summary.runs?.some(previous)) ||
        entry.retrievedMemory?.some(hit => hit.kind === 'memory' ? outdated(hit) : hit.kind === 'run' && previous(hit.id)))
      cache.set(id, stale)
      return stale
    }
    filters.set(project, { key, check })
    return check
  }

  return { draft, list, update, prepare, recall, scrub, reference, revision, staleRun, citationLive, explain }
}

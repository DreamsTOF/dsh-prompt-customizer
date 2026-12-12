/**
 * skills/McpAddModal — 粘贴添加 MCP Server（JSON / DSH 原生 YAML：校验预览 → 落盘）。
 */
import type * as React from 'react'
import { useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  detectMcpFormat, mcpEditFormatOptions, type McpConfigFormat, type McpFormatCapabilities,
} from './mcp-state.js'
import { css } from './styles.js'

/**
 * 粘贴添加 MCP：JSON（其它 harness 的 `.mcp.json` 形态）或 DSH 原生 YAML，
 * 先「校验并预览」（宿主解析，带行号报错），确认后写入目标（全局 patch / 预设）。
 * 一次粘贴可含多个 server；已存在的 serverName 自动跳过。
 */
export function McpPasteAdd({ t, presetId, onAdded, onCancel, workspace, editServer, editText, onEdited, editSource, editPreset, editWorkspace, editFormat, editCapabilities }: {
  t: (key: string, params?: Record<string, string | number>) => string
  /** 目标预设；undefined = 全局 profile patch。 */
  presetId?: string
  /** 面板当前选中的工作区（提供后才能「添加到当前工作区」）。 */
  workspace?: string | null
  /** 添加成功回调：带上本次新增的 serverName（面板据此自动等工具注册）。 */
  onAdded: (added: string[]) => void
  onCancel: () => void
  /** 编辑模式：要编辑的 serverName（全局 profile patch）。 */
  editServer?: string
  /** 编辑模式：当前 config 原文（YAML 子块，已去缩进）。 */
  editText?: string
  /** 编辑保存成功回调。 */
  onEdited?: () => void
  /** 编辑来源：global / preset / workspace。 */
  editSource?: 'global' | 'preset' | 'workspace'
  editPreset?: string
  editWorkspace?: string
  /** 服务端返回的编辑格式；缺省时按文本形态兜底（不按 source 猜）。 */
  editFormat?: McpConfigFormat
  /** 服务端返回的编辑能力（可切换的格式）。 */
  editCapabilities?: McpFormatCapabilities
}): React.JSX.Element {
  /** 编辑入口不再按「global=YAML / preset=JSON」推断：用服务端 format，其次看文本形态。 */
  const initialFormat: McpConfigFormat = editServer !== undefined
    ? (editFormat ?? detectMcpFormat(editText ?? ''))
    : 'json'
  const [format, setFormat] = useState<McpConfigFormat>(initialFormat)
  /** 编辑模式且服务端未声明能力时只保留当前格式，避免切到宿主不接受的格式。 */
  // 编辑全局 profile patch 时保留 JSON 入口：宿主回显是 YAML，但用户仍可通过
  // /mcp-format 互转后以 JSON 编辑；仅预设/工作区的原生 .mcp.json 只保留 JSON。
  const formatOptions = mcpEditFormatOptions(
    editServer === undefined ? undefined : editSource,
    initialFormat,
    editCapabilities,
  )
  const [text, setText] = useState(editText ?? '')
  const [reload, setReload] = useState(false)
  const [busy, setBusy] = useState<'preview' | 'add' | null>(null)
  const [preview, setPreview] = useState<{ names: string[]; yaml: string } | null>(null)
  const [errors, setErrors] = useState<string[]>([])
  const [warnings, setWarnings] = useState<string[]>([])
  const [notice, setNotice] = useState<string | null>(null)
  /**
 * 落点：默认全局（profile patch）。选工作区时写该工作区项目根的 `.mcp.json`
 * （主流 agent 通用格式，首次新建、后续合并），只在该工作区注入 ——
 * 同名 server 可以两个工作区各配一份。
   */
  const [scope, setScope] = useState<'global' | 'workspace'>('global')
  const target = presetId === undefined ? 'global' : 'preset'
  const placeholder = format === 'json'
    ? '{ "mcpServers": { "my-server": { "command": "npx", "args": ["-y", "@scope/mcp-server"] } } }'
    : 'mcpServers:\n  my-server:\n    command: npx\n    args: ["-y", "@scope/mcp-server"]'
  const empty = text.trim() === ''

  const call = (path: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> =>
    fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
    }).then(async (response) => {
      const body = await response.json().catch(() => null) as Record<string, unknown> | null
      return body ?? { ok: false, error: `HTTP ${response.status}` }
    })

  const reset = (): void => { setErrors([]); setWarnings([]); setNotice(null); setPreview(null) }

  // 切换 JSON / YAML：把当前文本按目标格式实际改写（调用宿主 /mcp-format 互转），而不是只改标签。
  const switchFormat = (next: McpConfigFormat): void => {
    if (next === format) return
    if (text.trim() === '') { setFormat(next); reset(); return }
    setBusy('preview')
    void call('/api/triad/mcp-format', { format, text, to: next })
      .then((body) => {
        if (body.ok === true && typeof body.text === 'string') { setText(body.text); setFormat(next); reset() }
        else setErrors(Array.isArray(body.errors) ? (body.errors as string[]) : [String(body.error ?? 'format convert failed')])
      })
      .catch((error: unknown) => { setErrors([error instanceof Error ? error.message : String(error)]) })
      .finally(() => { setBusy(null) })
  }

  const previewNow = (): void => {
    if (busy !== null || empty) return
    setBusy('preview'); reset()
    void call('/api/triad/mcp-preview', { format, text, target })
      .then((body) => {
        const list = Array.isArray(body.errors) ? (body.errors as string[]) : []
        setErrors(list)
        if (Array.isArray(body.warnings)) setWarnings(body.warnings as string[])
        if (typeof body.yaml === 'string') {
          const servers = Array.isArray(body.servers) ? (body.servers as Array<{ name?: unknown }>) : []
          setPreview({ names: servers.map(item => String(item.name ?? '')), yaml: body.yaml })
        }
        if (list.length === 0 && typeof body.error === 'string') setErrors([body.error])
      })
      .catch((error: unknown) => { setErrors([error instanceof Error ? error.message : String(error)]) })
      .finally(() => { setBusy(null) })
  }

  const addNow = (): void => {
    if (busy !== null || empty) return
    setBusy('add'); reset()
    // 编辑模式：改全局 profile patch 里该 server 的 config（复用 remove+append，带 .bak）。
    if (editServer !== undefined) {
      const payload = editSource === 'preset'
        ? { source: 'preset', preset: editPreset, serverName: editServer, format, text, reload }
        : editSource === 'workspace'
          ? { source: 'workspace', workspace: editWorkspace, serverName: editServer, format, text, reload }
          : { serverName: editServer, format, text, reload }
      void call('/api/triad/mcp-edit', payload)
        .then((body) => {
          const list = Array.isArray(body.errors) ? (body.errors as string[]) : []
          if (list.length > 0) { setErrors(list); return }
          if (body.ok !== true) { setErrors([String(body.error ?? t('mcpPasteFailed'))]); return }
          setNotice(t('mcpEditSaved'))
          onEdited?.()
        })
        .catch((error: unknown) => { setErrors([error instanceof Error ? error.message : String(error)]) })
        .finally(() => { setBusy(null) })
      return
    }
    const path = presetId === undefined
      ? '/api/triad/mcp-config'
      : `/api/triad/mcp-presets/${encodeURIComponent(presetId)}/servers`
    const toWorkspace = presetId === undefined && scope === 'workspace' && typeof workspace === 'string' && workspace !== ''
    const payload = presetId === undefined
      ? { action: 'add', format, text, ...toWorkspace ? { scope: 'workspace', workspace } : {} }
      : { format, text }
    void call(path, payload)
      .then((body) => {
        const list = Array.isArray(body.errors) ? (body.errors as string[]) : []
        if (list.length > 0) {
          setErrors(list)
          if (Array.isArray(body.warnings)) setWarnings(body.warnings as string[])
          return
        }
        if (body.ok !== true) { setErrors([String(body.error ?? t('mcpPasteFailed'))]); return }
        const added = Array.isArray(body.added) ? (body.added as string[]) : []
        const skipped = Array.isArray(body.skipped) ? (body.skipped as number | string[]) : []
        setNotice(t('mcpPasteAdded', { added: added.length, skipped: Array.isArray(skipped) ? skipped.length : Number(skipped) }))
        if (Array.isArray(body.warnings)) setWarnings(body.warnings as string[])
        onAdded(added)
      })
      .catch((error: unknown) => { setErrors([error instanceof Error ? error.message : String(error)]) })
      .finally(() => { setBusy(null) })
  }

  return (
    <div className={css.mcpAddForm}>
      <p className={css.installHint}>
        {t('mcpPasteHint', { scope: presetId === undefined ? t('mcpPasteScopeGlobal') : `${t('mcpPasteScopePreset')} “${presetId}”` })}
      </p>
      <div className={css.installRow}>
        <div className={css.mcpAddTypeRow} role="group" aria-label={t('mcpPasteFormat')}>
          {formatOptions.map(value => (
            <button
              key={value}
              type="button"
              className={`${css.mcpAddTypeBtn} ${format === value ? css.mcpAddTypeActive : ''}`}
              data-active={format === value || undefined}
              aria-pressed={format === value}
              onClick={() => { switchFormat(value) }}
            >
              {value.toUpperCase()}{value === 'yaml' ? ` · ${t('mcpPasteNative')}` : ''}
            </button>
          ))}
        </div>
      </div>
      {/* 落点选择：默认全局；选工作区时写该工作区自己的 .mcp.json。 */}
      {editServer === undefined && presetId === undefined && typeof workspace === 'string' && workspace !== '' && (
        <div className={css.installRow}>
          <div className={css.mcpAddTypeRow} role="group" aria-label={t('addScopeLabel')}>
            {(['global', 'workspace'] as const).map(value => (
              <button
                key={value}
                type="button"
                className={`${css.mcpAddTypeBtn} ${scope === value ? css.mcpAddTypeActive : ''}`}
                data-active={scope === value || undefined}
                aria-pressed={scope === value}
                title={value === 'workspace' ? workspace : undefined}
                onClick={() => { setScope(value); reset() }}
              >
                {value === 'global' ? t('addScopeGlobal') : t('addScopeWorkspace')}
              </button>
            ))}
          </div>
        </div>
      )}
      <textarea
        className={css.inlineInput}
        value={text}
        placeholder={placeholder}
        aria-label={t('mcpPasteFormat')}
        rows={8}
        spellCheck={false}
        autoFocus
        style={{
          fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
          fontSize: 12,
          lineHeight: '18px',
          minHeight: 120,
          resize: 'vertical',
          whiteSpace: 'pre',
        }}
        onChange={(event) => { setText(event.currentTarget.value); reset() }}
      />
      {errors.length > 0 && (
        <div className={css.error} role="alert">
          {errors.map(item => <div key={item}>{item}</div>)}
        </div>
      )}
      {warnings.length > 0 && (
        <div className={css.installHint} role="status">
          {warnings.map(item => <div key={item}>· {item}</div>)}
        </div>
      )}
      {preview !== null && (
        <div>
          <p className={css.installHint}>{t('mcpPasteParsed', { n: preview.names.length, names: preview.names.join(', ') })}</p>
          <pre style={{
            margin: 0,
            maxHeight: 200,
            overflow: 'auto',
            fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
            fontSize: 11,
            lineHeight: '16px',
            whiteSpace: 'pre-wrap',
          }}>{preview.yaml}</pre>
        </div>
      )}
      {notice !== null && <p className={css.mcpCopyHint} role="status">{notice}</p>}
      {editServer !== undefined && (
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, fontSize: 12, cursor: 'pointer' }}>
          <input type="checkbox" checked={reload} onChange={(event) => setReload(event.currentTarget.checked)} />
          {t('mcpEditReload')}
        </label>
      )}
      <div className={css.inlineForm}>
        <Button variant="outline" type="button" disabled={busy !== null || empty} onClick={previewNow}>
          {busy === 'preview' ? t('mcpPasteChecking') : t('mcpPasteCheck')}
        </Button>
        <Button variant="primary" type="button" disabled={busy !== null || empty} onClick={addNow}>
          {busy === 'add' ? t('mcpPasteAdding') : t('mcpAddConfirm')}
        </Button>
        <Button variant="outline" type="button" onClick={onCancel}>{t('cancel')}</Button>
      </div>
    </div>
  )
}

/** 添加全局 MCP Server 弹窗：粘贴 JSON / DSH 原生 YAML，直接写入 profile patch。 */
export function McpAddModal({ t, open, onClose, onAdded }: {
  t: (key: string) => string
  open: boolean
  onClose: () => void
  onAdded: (added: string[]) => void
}): React.JSX.Element {
  return (
    <Modal open={open} onClose={onClose} closeLabel={t('close')} title={t('mcpAddModalTitle')}>
      <McpPasteAdd t={t} onAdded={onAdded} onCancel={onClose} />
    </Modal>
  )
}

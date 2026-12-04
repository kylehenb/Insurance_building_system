'use client'

import { useEffect, useState } from 'react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Button } from '@/components/ui/button'

type State = { enabled: boolean; dailyLimit: number; insurerSlipDays: number; canChange: boolean }

// Job plans (tech spec §26): one plan per job instead of one card per email
export function JobPlansCard() {
  const [state, setState] = useState<State | null>(null)
  const [limit, setLimit] = useState('')
  const [slip, setSlip] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    fetch('/api/plans/settings').then(r => r.ok ? r.json() : Promise.reject(new Error('load failed')))
      .then((s: State) => { setState(s); setLimit(String(s.dailyLimit)); setSlip(String(s.insurerSlipDays)) })
      .catch(() => setError('Could not load job plan settings'))
  }, [])

  async function save(change: Record<string, unknown>) {
    setSaving(true)
    setError(null)
    const res = await fetch('/api/plans/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change) })
    setSaving(false)
    if (!res.ok) {
      setError((await res.json().catch(() => ({}))).error ?? 'Could not save')
      return false
    }
    return true
  }

  if (!state) return error ? <p className="text-sm text-red-600 mb-4">{error}</p> : null
  const off = !state.canChange || saving
  const numbersChanged = limit !== String(state.dailyLimit) || slip !== String(state.insurerSlipDays)

  return (
    <Card className="mb-4">
      <CardHeader>
        <div className="flex items-start justify-between gap-4">
          <div>
            <CardTitle>Job plans</CardTitle>
            <CardDescription className="mt-1">
              IRC keeps one plan per job and works out every knock-on step (trades, homeowner, insurer) as one package to approve.
              Off: every email gets its own action card, as before.
            </CardDescription>
          </div>
          <Switch
            checked={state.enabled}
            disabled={off}
            onCheckedChange={async on => { if (await save({ enabled: on })) setState({ ...state, enabled: on }) }}
          />
        </div>
      </CardHeader>
      <CardContent className="grid grid-cols-1 sm:grid-cols-3 gap-4 items-end">
        <div>
          <Label htmlFor="plan-limit">AI requests a day (cap)</Label>
          <Input id="plan-limit" type="number" min={0} value={limit} disabled={off} onChange={e => setLimit(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="plan-slip">Tell the insurer after a slip of (days)</Label>
          <Input id="plan-slip" type="number" min={0} value={slip} disabled={off} onChange={e => setSlip(e.target.value)} />
        </div>
        <Button
          disabled={off || !numbersChanged}
          onClick={async () => {
            const change = { dailyLimit: Number(limit), insurerSlipDays: Number(slip) }
            if (await save(change)) setState({ ...state, ...change })
          }}
        >Save</Button>
        {error && <p className="text-sm text-red-600 sm:col-span-3">{error}</p>}
        {!state.canChange && <p className="text-sm text-grey-600 sm:col-span-3">You can&apos;t change these settings.</p>}
      </CardContent>
    </Card>
  )
}

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { PageHeader, useMe } from '../components/Layout';
import { Badge, Button, Card, CardHeader, Drawer, Empty, ExtLink, Field, KpiCard, Modal, SectionLabel, Segmented, Select, TextArea, TextInput, cx } from '../components/ui';
import { Range, inWindow, matchesPlace } from '../components/Filters';
import WorldMap, { MapPoint } from '../components/WorldMap';
import Checkpoints from '../components/Checkpoints';
import { Attachments, Comments } from '../components/Collab';
import Icon, { IconName } from '../components/Icon';
import { useData } from '../lib/hooks';
import { db, loadGrants, loadHealth, loadInsights } from '../lib/store';
import { FIT_OPTIONS, fitScore, parseCountries, parseDeadline, pipelineId } from '../lib/pipeline';
import { useWorld, NO_COUNTRIES, REGIONS, placeLabel } from '../lib/world';
import { daysUntil, fmtDate, fmtNum, fmtTime, fmtUsd, relDays, scoreTone } from '../lib/format';
import { peopleOptions, personName, usePeople } from '../lib/team';
import type { Country, Grant, GrantCheckpoint, GrantTracking, Insight } from '../lib/types';
import { checkpointDone } from '../lib/projects';

/* Market View: open funding, disease burden and public-health signals on one page, filtered by one place. */

type Tracked = GrantTracking & { id: string };
const STATUS: { value: GrantTracking['status']; label: string; cls: string }[] = [
  { value: 'watching', label: 'Watching', cls: 'bg-gray-100 text-gray-700' },
  { value: 'pursuing', label: 'Pursuing', cls: 'bg-brand-50 text-brand-700' },
  { value: 'submitted', label: 'Submitted', cls: 'bg-blue-50 text-blue-700' },
  { value: 'won', label: 'Won', cls: 'bg-green-50 text-green-700' },
  { value: 'lost', label: 'Not funded', cls: 'bg-red-50 text-red-700' },
  { value: 'dropped', label: 'Dropped', cls: 'bg-gray-100 text-gray-500' },
];
const statusOf = (s?: string) => STATUS.find((x) => x.value === s) || STATUS[0];
const STATUS_ORDER = ['submitted', 'pursuing', 'watching', 'won', 'lost', 'dropped'];
type View = 'pipeline' | 'discovered' | 'all';
type Layer = 'funding' | 'burden';

export const KINDS: { value: Insight['kind']; label: string; icon: IconName; cls: string }[] = [
  { value: 'outbreak', label: 'Outbreaks', icon: 'alert', cls: 'bg-red-50 text-red-700' },
  { value: 'news', label: 'News', icon: 'newspaper', cls: 'bg-brand-50 text-brand-700' },
  { value: 'research', label: 'Research', icon: 'flask', cls: 'bg-purple-50 text-purple-700' },
  { value: 'tender', label: 'Tenders', icon: 'clipboard', cls: 'bg-orange-50 text-orange-700' },
  { value: 'report', label: 'Reports', icon: 'file', cls: 'bg-gray-100 text-gray-700' },
  { value: 'social', label: 'Social', icon: 'message', cls: 'bg-blue-50 text-blue-700' },
];
const FIT = { strong: '#5aa5a6', possible: '#f3c766', weak: '#b8bec6' };
const DAY = 86400000;
const NO_YEARS: number[] = [];

/** Found by the daily grant scout (Gemini), rather than a raw feed like Grants.gov. */
const isScout = (g: Grant) => String(g.source_id || '').startsWith('scout');
const isNew = (g: Grant) => isScout(g) && !g.curated && Date.now() - new Date(g.fetched_at).getTime() < 7 * DAY;
/** Pipeline = the team's own entries, scout finds rated High/Medium, and anything the team is actively pursuing. */
function inPipeline(g: Grant, status?: string) {
  return !!g.curated || (isScout(g) && (g.score ?? 0) >= 55) || ['pursuing', 'submitted', 'won'].includes(status || '');
}

/** Upcoming deadlines first, then rolling / no date, then deadlines already passed. */
function dueKey(g: Grant) {
  const d = daysUntil(g.deadline);
  if (d === null) return '1';
  return d >= 0 ? `0${g.deadline}` : `2${g.deadline}`;
}

function deadlineLabel(g: Grant) {
  if (g.deadline) return fmtDate(g.deadline);
  return g.deadline_text ? g.deadline_text.split(/[;(]/)[0].trim() : 'No deadline';
}

function FitBadge({ g }: { g: Grant }) {
  if (g.fit) {
    const cls = /^high/i.test(g.fit) ? 'bg-green-50 text-green-700' : /^medium/i.test(g.fit) ? 'bg-amber-50 text-amber-700' : 'bg-gray-100 text-gray-600';
    return <Badge className={cls}>{g.fit}</Badge>;
  }
  if (g.score == null) return <span className="text-gray-400 text-sm">—</span>;
  return <Badge className={scoreTone(g.score).cls}>{g.score} · {scoreTone(g.score).label}</Badge>;
}

function newTracking(g: Grant): Tracked {
  return { id: g.id, grant_id: g.id, assignee: null, status: 'watching' };
}

const recent = (iso: string, days: number) => Date.now() - +new Date(iso) < days * DAY;

export default function MarketPage() {
  const world = useWorld();
  const countries = world?.countries ?? NO_COUNTRIES;
  const grantsFeed = useData(loadGrants, [], { items: [], updated_at: null });
  const insightsFeed = useData(loadInsights, [], { items: [], updated_at: null });
  const health = useData(loadHealth, [], { updated_at: null, indicators: [] });
  const tracking = useData(() => db.list<Tracked>('grant_tracking'), [], []);
  const gcps = useData(() => db.list<GrantCheckpoint>('grant_checkpoints'), [], []);

  // one place filter and one search for the whole page
  const [region, setRegion] = useState('');
  const [country, setCountry] = useState('');
  const [q, setQ] = useState('');
  const place = { range: 'all' as Range, from: '', to: '', region, country };
  const pickCountry = (iso: string) => setCountry(country === iso ? '' : iso);

  // opportunities
  const [view, setView] = useState<View>('pipeline');
  const [due, setDue] = useState<Range>('all');
  const [status, setStatus] = useState('active');
  const [fit, setFit] = useState('');
  const [adding, setAdding] = useState(false);
  const [openId, setOpenIdState] = useState<string | null>(null);
  const [params, setParams] = useSearchParams();
  useEffect(() => {
    const o = params.get('open');
    if (o) setOpenIdState(o);
  }, [params]);
  const setOpenId = (id: string | null) => {
    setOpenIdState(id);
    if (!id && params.get('open')) setParams({}, { replace: true });
  };

  // map and signals
  const [layer, setLayer] = useState<Layer>('funding');
  const [showAlerts, setShowAlerts] = useState(true);
  const [kind, setKind] = useState('');
  const [since, setSince] = useState<Range>('30');
  const [shown, setShown] = useState(40);
  const oppRef = useRef<HTMLDivElement>(null);
  const sigRef = useRef<HTMLDivElement>(null);
  const go = (r: React.RefObject<HTMLDivElement>) => r.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });

  const tMap = useMemo(() => new Map(tracking.data.map((t) => [t.grant_id, t])), [tracking.data]);
  const grants = grantsFeed.data.items;
  const ql = q.toLowerCase();

  /* ---- opportunities ---- */
  const inPlace = useMemo(() => grants.filter((g) => matchesPlace(g.countries, place, countries)).filter((g) => !ql || `${g.title} ${g.funder} ${g.summary} ${(g.themes || []).join(' ')} ${g.sector || ''} ${g.notes || ''}`.toLowerCase().includes(ql)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [grants, region, country, ql, countries]);
  const counts = useMemo(() => {
    const p = inPlace.filter((g) => inPipeline(g, tMap.get(g.id)?.status)).length;
    return { pipeline: p, discovered: inPlace.length - p, fresh: inPlace.filter((g) => isNew(g) && (g.score ?? 0) >= 55).length };
  }, [inPlace, tMap]);
  const filtered = useMemo(() => inPlace
    .filter((g) => view === 'all' || (view === 'pipeline') === inPipeline(g, tMap.get(g.id)?.status))
    .filter((g) => inWindow(g.deadline, { ...place, range: due }, true))
    .filter((g) => {
      const st = tMap.get(g.id)?.status || 'watching';
      return !status || (status === 'active' ? !['dropped', 'lost'].includes(st) : st === status);
    })
    .filter((g) => !fit || (fit === 'strong' ? (g.score ?? -1) >= 70 : (g.score ?? -1) >= 45))
    .sort((a, b) =>
      view === 'pipeline'
        ? STATUS_ORDER.indexOf(tMap.get(a.id)?.status || 'watching') - STATUS_ORDER.indexOf(tMap.get(b.id)?.status || 'watching') || dueKey(a).localeCompare(dueKey(b)) || (b.score ?? -1) - (a.score ?? -1)
        : (b.score ?? -1) - (a.score ?? -1) || (a.deadline || '9999').localeCompare(b.deadline || '9999')),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [inPlace, view, due, status, fit, tMap]);
  const openCalls = inPlace.filter((g) => (daysUntil(g.deadline) ?? 1) >= 0);
  const closing30 = openCalls.filter((g) => (daysUntil(g.deadline) ?? 999) <= 30);
  const strong = openCalls.filter((g) => (g.score ?? 0) >= 70);
  const pursuing = inPlace.filter((g) => ['pursuing', 'submitted'].includes(tMap.get(g.id)?.status || ''));
  const noOwner = pursuing.filter((g) => !tMap.get(g.id)?.assignee);

  /* ---- signals (news, outbreaks, research, tenders...) ---- */
  const signalsInPlace = useMemo(() => insightsFeed.data.items
    .filter((i) => matchesPlace(i.countries, place, countries))
    .filter((i) => !ql || `${i.title} ${i.summary} ${(i.diseases || []).join(' ')}`.toLowerCase().includes(ql))
    .sort((a, b) => b.published_at.localeCompare(a.published_at)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [insightsFeed.data.items, region, country, ql, countries]);
  const signals = signalsInPlace.filter((i) => inWindow(i.published_at, { ...place, range: since }));
  const feed = kind ? signals.filter((i) => i.kind === kind) : signals;
  const alerts = signalsInPlace.filter((i) => i.kind === 'outbreak' && recent(i.published_at, 90));
  const fresh = signalsInPlace.filter((i) => recent(i.published_at, 7));

  /* ---- disease burden ---- */
  const inds = health.data.indicators;
  const [indKey, setIndKey] = useState('');
  const ind = inds.find((i) => i.key === indKey) || inds[0];
  const years = ind?.years ?? NO_YEARS;
  const bestYear = useMemo(() => {
    // the most recent year with decent coverage
    if (!ind) return '';
    const n = years.map((y) => Object.values(ind.values).filter((v) => v[y] !== undefined).length);
    const max = Math.max(0, ...n);
    for (let i = years.length - 1; i >= 0; i--) if (n[i] >= max * 0.6) return String(years[i]);
    return String(years[years.length - 1] || '');
  }, [ind, years]);
  const [yearPick, setYear] = useState('');
  const year = years.map(String).includes(yearPick) ? yearPick : bestYear;
  const regionSet = useMemo(() => new Set(countries.filter((c) => !region || c.region === region).map((c) => c.iso3)), [countries, region]);
  const burden = useMemo(() => {
    const out: Record<string, number> = {};
    if (ind && year) for (const [iso, byYear] of Object.entries(ind.values)) if (byYear[year] !== undefined && regionSet.has(iso)) out[iso] = byYear[year];
    return out;
  }, [ind, year, regionSet]);
  const ranked = Object.entries(burden).sort((a, b) => b[1] - a[1]);
  const nameOf = (iso: string) => countries.find((c) => c.iso3 === iso)?.name || health.data.names?.[iso] || iso;
  const fmtB = (v: number) => fmtNum(v, v < 10 ? 1 : 0);

  /* ---- map ---- */
  const byCountry = useMemo(() => {
    const by = new Map<string, Grant[]>();
    for (const g of openCalls) for (const c of g.countries || []) if (c !== 'GLOBAL') by.set(c, [...(by.get(c) || []), g]);
    return by;
  }, [openCalls]);
  const { fills, fillLabels } = useMemo(() => {
    const fills: Record<string, string> = {};
    const fillLabels: Record<string, string> = {};
    byCountry.forEach((list, iso) => {
      const best = Math.max(...list.map((g) => g.score ?? 0));
      fills[iso] = best >= 70 ? FIT.strong : best >= 45 ? FIT.possible : FIT.weak;
      fillLabels[iso] = `${list.length} open call${list.length > 1 ? 's' : ''} · best fit ${best || 'not scored'} · click to filter`;
    });
    return { fills, fillLabels };
  }, [byCountry]);
  const points: MapPoint[] = useMemo(() => {
    const out: MapPoint[] = [];
    if (layer === 'funding')
      byCountry.forEach((list, iso) => {
        const c = countries.find((x) => x.iso3 === iso);
        if (!c) return;
        const best = Math.max(...list.map((g) => g.score ?? 0));
        const sorted = [...list].sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
        out.push({
          id: iso, kind: 'Open calls', lng: c.lng, lat: c.lat, size: 5 + Math.min(14, Math.sqrt(list.length) * 4), color: best >= 70 ? '#316d6e' : best >= 45 ? '#eda100' : '#9ca3af',
          label: `${c.name}: ${list.length} open call${list.length > 1 ? 's' : ''}`, sub: `Best fit ${best || 'not scored'}`,
          items: sorted.map((g) => ({ label: g.title, href: `#/market?open=${g.id}`, meta: `${g.fit ? `${g.fit} fit · ` : g.score != null ? `fit ${g.score} · ` : ''}${deadlineLabel(g)}` })),
        });
      });
    if (showAlerts)
      for (const a of alerts)
        for (const iso of a.countries) {
          const c = countries.find((x) => x.iso3 === iso);
          if (c) out.push({ id: `o-${a.id}-${iso}`, kind: 'Outbreak alert', lng: c.lng + 1.5, lat: c.lat - 1.5, size: 7, color: '#d03b3b', label: a.title, sub: `${c.name} · ${fmtDate(a.published_at)} · ${a.source_name}`, items: a.summary ? [{ label: a.summary }] : [], href: a.url, cta: 'Read the notice' });
        }
    return out;
  }, [layer, byCountry, countries, showAlerts, alerts]);
  const globalCount = openCalls.filter((g) => g.countries?.includes('GLOBAL')).length;
  const selected = grants.find((g) => g.id === openId) || null;
  const updated = [grantsFeed.data.updated_at, insightsFeed.data.updated_at].filter(Boolean).sort().pop() || null;

  return (
    <>
      <PageHeader
        title="Market View"
        subtitle="Open funding, disease burden and public-health signals in one place. A grant scout runs every morning; news and outbreak feeds refresh through the day."
        updatedAt={updated}
        actions={<Button variant="primary" icon="plus" onClick={() => setAdding(true)}>Add opportunity</Button>}
      />

      <div className="flex flex-wrap items-center gap-3 mb-6">
        <Select className="w-[200px]" value={region} onChange={(r) => { setRegion(r); setCountry(''); }} placeholder="All regions" options={REGIONS.map((r) => ({ value: r, label: r }))} />
        <Select className="w-[220px]" value={country} onChange={setCountry} placeholder="All countries" options={countries.filter((c) => !region || c.region === region).map((c) => ({ value: c.iso3, label: c.name }))} />
        <div className="relative">
          <Icon name="search" size={17} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <TextInput placeholder="Search calls and signals" value={q} onChange={(e) => setQ(e.target.value)} className="pl-9 w-[260px]" />
        </div>
        {(region || country || q) && <button type="button" className="text-sm text-brand-700 hover:underline" onClick={() => { setRegion(''); setCountry(''); setQ(''); }}>Clear</button>}
      </div>

      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-4 mb-6">
        <KpiCard icon="coins" label="Open calls" value={openCalls.length} foot={`${fmtUsd(openCalls.reduce((s, g) => s + (g.amount_usd || 0), 0))} stated`} onClick={() => { setView('all'); setStatus(''); setDue('all'); go(oppRef); }} />
        <KpiCard icon="clock" tint="orange" label="Closing in 30 days" value={closing30.length} foot="act on these first" onClick={() => { setDue('30'); go(oppRef); }} />
        <KpiCard icon="target" tint="green" label="High fit" value={strong.length} foot="fit score 70+" onClick={() => { setFit('strong'); go(oppRef); }} />
        <KpiCard icon="flag" tint="purple" label="Pursuing or submitted" value={pursuing.length} foot={noOwner.length ? `${noOwner.length} without an owner` : 'all have an owner'} onClick={() => { setView('pipeline'); setStatus('pursuing'); go(oppRef); }} />
        <KpiCard icon="alert" tint="red" label="Outbreak alerts" value={alerts.length} foot="WHO outbreak news, 90 days" onClick={() => { setKind('outbreak'); setSince('90'); go(sigRef); }} />
        <KpiCard icon="newspaper" tint="blue" label="New signals" value={fresh.length} foot="news, research, tenders · 7 days" onClick={() => { setKind(''); setSince('7'); go(sigRef); }} />
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-[1.6fr_1fr] gap-6 mb-6">
        <Card>
          <h3 className="text-xl font-semibold text-gray-900">{layer === 'funding' ? 'Where the money is' : ind ? `${ind.name}, ${year}` : 'Disease burden'}</h3>
          <p className="text-sm text-gray-500 mt-1">
            {layer === 'funding' ? 'Open calls by eligible country. Click a country to filter the page.' : ind ? <>{ind.unit} · <ExtLink href={ind.source_url}>{ind.source_name}</ExtLink> · click a country to filter the page</> : 'No datasets loaded yet.'}
          </p>
          <div className="flex flex-wrap items-center gap-2 mt-4 mb-3">
            <Segmented value={layer} onChange={setLayer} options={[{ value: 'funding', label: 'Funding' }, { value: 'burden', label: 'Disease burden' }]} />
            {layer === 'burden' && inds.length > 0 && (
              <>
                <Select className="w-[260px] max-w-full" value={ind?.key || ''} onChange={setIndKey} options={inds.map((i) => ({ value: i.key, label: i.name }))} />
                <Select className="w-[110px]" value={year} onChange={setYear} options={[...years].reverse().map((y) => ({ value: String(y), label: String(y) }))} />
              </>
            )}
            <label className="inline-flex items-center gap-2 text-sm text-gray-700 bg-white border border-gray-200 rounded-xl px-3 h-11">
              <input type="checkbox" checked={showAlerts} onChange={(e) => setShowAlerts(e.target.checked)} className="accent-red-600" />
              Outbreak alerts ({alerts.length})
            </label>
          </div>
          {layer === 'funding' ? (
            <WorldMap geo={world?.geo || null} points={points} fills={fills} fillLabels={fillLabels} selected={country || null} onPointClick={(id) => !id.startsWith('o-') && setCountry(id)} onCountryClick={pickCountry} height={440}
              legend={[{ color: FIT.strong, label: 'Strong fit (70+)' }, { color: FIT.possible, label: 'Possible fit (45–69)' }, { color: FIT.weak, label: 'Weak fit or not scored' }]}
              overlay={globalCount ? <span className="bg-white/95 border border-gray-200 rounded-lg px-2.5 py-1 text-xs text-gray-700 shadow-card">+ {globalCount} global / multi-country call{globalCount > 1 ? 's' : ''}</span> : undefined} />
          ) : (
            <WorldMap geo={world?.geo || null} values={burden} valueLabel={(v) => `${fmtB(v)} ${ind?.unit || ''}`} legendTitle={ind?.unit} points={points} selected={country || null} onCountryClick={pickCountry} height={440} />
          )}
        </Card>

        <Card className="flex flex-col">
          {layer === 'funding' ? (
            <>
              <CardHeader title="Up next" subtitle="Pipeline calls, nearest deadline first" />
              <div className="flex-1 overflow-y-auto -mx-2 max-h-[520px]">
                {openCalls.filter((g) => inPipeline(g, tMap.get(g.id)?.status)).sort((a, b) => dueKey(a).localeCompare(dueKey(b))).slice(0, 20).map((g) => (
                  <button key={g.id} type="button" onClick={() => setOpenId(g.id)} className="w-full text-left px-2 py-3 rounded-xl hover:bg-gray-50 border-b border-gray-100 last:border-0">
                    <div className="flex items-start gap-2 min-w-0">
                      <span className="font-medium text-gray-900 text-[15px] leading-snug line-clamp-2 flex-1 min-w-0">{g.title}</span>
                      <FitBadge g={g} />
                    </div>
                    <div className="text-sm text-gray-500 mt-1 flex flex-wrap gap-x-3">
                      <span>{g.funder}</span>
                      <span className={cx((daysUntil(g.deadline) ?? 99) <= 14 && 'text-red-600')}>{g.deadline ? `Due ${fmtDate(g.deadline)}` : deadlineLabel(g)}</span>
                      {tMap.get(g.id)?.assignee && <span>· {personName(tMap.get(g.id)?.assignee)}</span>}
                    </div>
                  </button>
                ))}
                {!grantsFeed.loading && !openCalls.some((g) => inPipeline(g, tMap.get(g.id)?.status)) && <Empty icon="coins" title="Nothing open in the pipeline">{grants.length ? 'Loosen the place filter, or browse discovered calls below.' : 'The scout runs every morning; you can also add an opportunity yourself.'}</Empty>}
              </div>
            </>
          ) : (
            <>
              <CardHeader title={region ? `Highest burden in ${region}` : 'Highest burden'} subtitle={ind ? `${ind.unit}, ${year}` : undefined} />
              <ol className="space-y-2 overflow-y-auto max-h-[520px] pr-1">
                {ranked.slice(0, 15).map(([iso, v], i) => (
                  <li key={iso}>
                    <button type="button" onClick={() => pickCountry(iso)} className={cx('w-full text-left rounded-lg px-2 py-1.5 hover:bg-gray-50', country === iso && 'bg-brand-50')}>
                      <div className="flex justify-between text-[15px]">
                        <span className="text-gray-800"><span className="text-gray-400 tabular-nums mr-2">{i + 1}</span>{nameOf(iso)}</span>
                        <span className="tabular-nums font-medium text-gray-900">{fmtB(v)}</span>
                      </div>
                      <div className="h-2 rounded-full bg-gray-100 mt-1 overflow-hidden"><div className="h-full rounded-full bg-brand-500" style={{ width: `${(v / ranked[0][1]) * 100}%` }} /></div>
                    </button>
                  </li>
                ))}
              </ol>
              {country && !ranked.slice(0, 15).some(([i]) => i === country) && (
                <p className="text-sm text-gray-600 mt-3 border-t border-gray-100 pt-3">{nameOf(country)}: {burden[country] !== undefined ? <><b>{fmtB(burden[country])}</b> · rank {ranked.findIndex(([i]) => i === country) + 1} of {ranked.length}</> : 'no value for this year'}</p>
              )}
              {!health.loading && !inds.length && <Empty icon="globe" title="No datasets yet">The health datasets job runs daily.</Empty>}
            </>
          )}
        </Card>
      </div>

      <div ref={oppRef} className="scroll-mt-6">
        <Card pad={false} className="mb-6">
          <div className="p-6 pb-3 space-y-3">
            <CardHeader title="Opportunities" subtitle={`${filtered.length} in view · ${view === 'pipeline' ? `submitted and pursuing first, then by deadline${counts.fresh ? ` · ${counts.fresh} new this week` : ''}` : view === 'discovered' ? 'lower-fit scout finds and raw listings (Grants.gov, NIH, UKRI); add good ones to the pipeline' : 'sorted by fit, then deadline'}`} />
            <div className="flex flex-wrap items-center gap-3">
              <Segmented value={view} onChange={(v) => { setView(v); setStatus(v === 'discovered' ? '' : 'active'); }} options={[
                { value: 'pipeline', label: `Pipeline (${counts.pipeline})` },
                { value: 'discovered', label: `Discovered (${counts.discovered})` },
                { value: 'all', label: 'All' },
              ]} />
              <Segmented size="sm" value={due} onChange={setDue} options={[{ value: '7', label: 'Closing 7d' }, { value: '30', label: '30d' }, { value: '90', label: '90d' }, { value: 'all', label: 'Any deadline' }]} />
              <Select className="w-[180px]" value={status} onChange={setStatus} placeholder="All statuses" options={[{ value: 'active', label: 'Active (not dropped)' }, ...STATUS.map((s) => ({ value: s.value, label: s.label }))]} />
              <Select className="w-[170px]" value={fit} onChange={setFit} placeholder="Any fit" options={[{ value: 'strong', label: 'High fit' }, { value: 'possible', label: 'Medium fit or better' }]} />
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-[15px]">
              <thead>
                <tr className="text-left text-sm text-gray-500 border-y border-gray-100 bg-gray-50/60">
                  <th className="font-medium px-6 py-3">Opportunity</th>
                  <th className="font-medium px-3 py-3">Amount</th>
                  <th className="font-medium px-3 py-3">Deadline</th>
                  <th className="font-medium px-3 py-3">Where</th>
                  <th className="font-medium px-3 py-3">Fit</th>
                  <th className="font-medium px-3 py-3">POC</th>
                  <th className="font-medium px-3 py-3">Stage</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((g) => {
                  const t = tMap.get(g.id);
                  const st = statusOf(t?.status);
                  const cps = gcps.data.filter((c) => c.grant_id === g.id).sort((a, b) => a.position - b.position);
                  const nextCp = cps.find((c) => !checkpointDone(c));
                  const d = daysUntil(g.deadline);
                  return (
                    <tr key={g.id} className="border-b border-gray-100 hover:bg-gray-50 cursor-pointer" onClick={() => setOpenId(g.id)}>
                      <td className="px-6 py-3 min-w-[300px] max-w-[460px]">
                        <div className="font-medium text-gray-900 line-clamp-2" title={g.title}>{g.title}</div>
                        <div className="text-sm text-gray-500 line-clamp-1">
                          {isNew(g) && <span className="mr-1.5 rounded bg-brand-600 px-1.5 py-px text-[11px] font-semibold text-white align-[1px]">NEW</span>}
                          {g.funder}{g.sector ? ` · ${g.sector}` : !g.curated ? ` · ${g.source_name}` : ''}
                        </div>
                      </td>
                      <td className="px-3 py-3 tabular-nums max-w-[200px]"><span className="line-clamp-2 text-sm">{g.amount_text || fmtUsd(g.amount_usd)}</span></td>
                      <td className={cx('px-3 py-3 whitespace-nowrap', d !== null && d < 0 ? 'text-gray-400' : d !== null && d <= 14 ? 'text-red-600' : '')}>
                        <span className="block max-w-[180px] truncate" title={g.deadline_text || ''}>{deadlineLabel(g)}</span>
                        {g.deadline && <div className="text-xs text-gray-500">{relDays(g.deadline)}</div>}
                      </td>
                      <td className="px-3 py-3 text-sm text-gray-600 max-w-[180px] truncate">{placeLabel(g.countries, countries)}</td>
                      <td className="px-3 py-3"><FitBadge g={g} /></td>
                      <td className="px-3 py-3 text-sm whitespace-nowrap">{personName(t?.assignee)}</td>
                      <td className="px-3 py-3 whitespace-nowrap">
                        <Badge className={st.cls}>{st.label}</Badge>
                        {cps.length > 0 && <div className="text-xs text-gray-500 mt-1 max-w-[180px] truncate" title={nextCp?.title}>{nextCp ? `Next: ${nextCp.title}${nextCp.target_date ? ` · ${fmtDate(nextCp.target_date)}` : ''}` : 'All checkpoints done'}</div>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {!grantsFeed.loading && filtered.length === 0 && <Empty icon="coins" title="No calls match these filters" />}
          </div>
        </Card>
      </div>

      <div ref={sigRef} className="scroll-mt-6">
        <Card pad={false}>
          <div className="p-6 pb-3 space-y-3">
            <CardHeader title="Signals" subtitle={`${feed.length} items · outbreaks, news, research and tenders, newest first`} right={<span className="text-sm text-gray-400">updated {fmtTime(insightsFeed.data.updated_at)}</span>} />
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" onClick={() => setKind('')} className={cx('h-9 px-3 rounded-full border text-sm', !kind ? 'bg-gray-900 text-white border-gray-900' : 'bg-white border-gray-200 text-gray-700 hover:bg-gray-50')}>All {signals.length}</button>
              {KINDS.map((k) => {
                const n = signals.filter((i) => i.kind === k.value).length;
                return (
                  <button key={k.value} type="button" onClick={() => setKind(kind === k.value ? '' : k.value)} disabled={!n && kind !== k.value}
                    className={cx('h-9 px-3 rounded-full border text-sm inline-flex items-center gap-1.5 disabled:opacity-40', kind === k.value ? 'bg-gray-900 text-white border-gray-900' : 'bg-white border-gray-200 text-gray-700 hover:bg-gray-50')}>
                    <Icon name={k.icon} size={14} />{k.label} {n}
                  </button>
                );
              })}
              <span className="ml-auto"><Segmented size="sm" value={since} onChange={(r) => { setSince(r); setShown(40); }} options={[{ value: '7', label: '7 days' }, { value: '30', label: '30 days' }, { value: '90', label: '90 days' }, { value: 'all', label: 'All' }]} /></span>
            </div>
          </div>
          <ul className="divide-y divide-gray-100 border-t border-gray-100">
            {feed.slice(0, shown).map((i) => {
              const k = KINDS.find((x) => x.value === i.kind) || KINDS[1];
              return (
                <li key={i.id} className="px-6 py-4 flex gap-4">
                  <span className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${k.cls}`}><Icon name={k.icon} size={19} /></span>
                  <div className="min-w-0 flex-1">
                    <a href={i.url} target="_blank" rel="noreferrer" className="font-medium text-[16px] text-gray-900 hover:text-brand-700">{i.title}</a>
                    {i.summary && <p className="text-[15px] text-gray-600 mt-1 line-clamp-3">{i.summary}</p>}
                    <div className="flex flex-wrap items-center gap-2 mt-2 text-sm text-gray-500">
                      <Badge className={k.cls}>{k.label}</Badge>
                      <span>{i.source_name}</span>
                      <span>· {fmtDate(i.published_at)}</span>
                      {i.countries?.length ? <span>· {placeLabel(i.countries, countries)}</span> : null}
                      {i.diseases?.slice(0, 3).map((d) => <Badge key={d} className="bg-gray-100 text-gray-700">{d}</Badge>)}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
          {feed.length > shown && <div className="p-4 text-center border-t border-gray-100"><Button onClick={() => setShown(shown + 40)}>Show {Math.min(40, feed.length - shown)} more</Button></div>}
          {!insightsFeed.loading && feed.length === 0 && <Empty icon="newspaper" title="Nothing in this window">{insightsFeed.data.items.length ? 'Widen the time window or clear the place filter.' : 'The signals job runs every few hours.'}</Empty>}
        </Card>
      </div>

      <GrantDrawer grant={selected} tracking={selected ? tMap.get(selected.id) : undefined} checkpoints={selected ? gcps.data.filter((c) => c.grant_id === selected.id) : []} countries={countries} onClose={() => setOpenId(null)} />
      {adding && <GrantForm countries={countries} onClose={() => setAdding(false)} onSaved={(id) => { setAdding(false); setView('pipeline'); setOpenId(id); }} />}
    </>
  );
}

function ScoreRing({ score }: { score?: number | null }) {
  const s = score ?? 0;
  const r = 34;
  const c = 2 * Math.PI * r;
  const tone = s >= 70 ? '#0ca30c' : s >= 45 ? '#eda100' : '#9ca3af';
  return (
    <svg width="88" height="88" viewBox="0 0 88 88" role="img" aria-label={`Suitability ${score ?? 'not scored'}`}>
      <circle cx="44" cy="44" r={r} fill="none" stroke="#eef0f2" strokeWidth="8" />
      <circle cx="44" cy="44" r={r} fill="none" stroke={tone} strokeWidth="8" strokeLinecap="round" strokeDasharray={`${(s / 100) * c} ${c}`} transform="rotate(-90 44 44)" />
      <text x="44" y="50" textAnchor="middle" fontSize="22" fontWeight="600" fill="#111827">{score ?? '—'}</text>
    </svg>
  );
}

function GrantDrawer({ grant, tracking, checkpoints, countries, onClose }: { grant: Grant | null; tracking?: Tracked; checkpoints: GrantCheckpoint[]; countries: Country[]; onClose: () => void }) {
  if (!grant) return null;
  const t = tracking || newTracking(grant);
  const save = (patch: Partial<Tracked>) => db.upsert<Tracked>('grant_tracking', { ...t, ...patch, updated_at: new Date().toISOString() });
  const tone = scoreTone(grant.score);
  return <GrantDrawerBody grant={grant} t={t} tracking={tracking} checkpoints={checkpoints} save={save} tone={tone} countries={countries} onClose={onClose} />;
}

function GrantDrawerBody({ grant, t, tracking, checkpoints, save, tone, countries, onClose }: any) {
  const me = useMe();
  const people = usePeople();
  const [editing, setEditing] = useState(false);
  const [notes, setNotes] = useState(grant.notes || '');
  useEffect(() => setNotes(grant.notes || ''), [grant.id, grant.notes]);
  const saveGrant = (patch: Partial<Grant>) => db.upsert('grants' as any, { ...grant, ...patch, updated_at: new Date().toISOString() } as any);
  return (
    <Drawer
      open
      onClose={onClose}
      title={grant.title}
      subtitle={
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span>{grant.funder}</span>
          {/^https?:\/\/.+\..+/.test(grant.url) && <ExtLink href={grant.url}>Open call page</ExtLink>}
          <Badge className={grant.curated ? 'bg-brand-50 text-brand-700' : 'bg-gray-100 text-gray-600'}>{grant.curated ? 'Added by the team' : isScout(grant) ? `Found by the scout · ${fmtTime(grant.fetched_at)}` : `Discovered · ${grant.source_name}`}</Badge>
        </span>
      }
    >
      <div className="flex flex-wrap gap-2 -mt-1">
        {grant.curated ? (
          <Button icon="edit" onClick={() => setEditing(true)}>Edit details</Button>
        ) : (
          <Button variant="primary" icon="plus" onClick={() => saveGrant({ curated: true, added_by: me.email })}>{isScout(grant) && (grant.score ?? 0) >= 55 ? 'Keep in pipeline' : 'Add to pipeline'}</Button>
        )}
        {!grant.curated && t.status !== 'dropped' && <Button icon="x" onClick={() => save({ status: 'dropped' })}>Not relevant</Button>}
        {grant.curated && <Button variant="ghost" onClick={() => saveGrant({ curated: false })}>Remove from pipeline</Button>}
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {[
          ['Amount', grant.amount_text || fmtUsd(grant.amount_usd)],
          ['Deadline', grant.deadline ? `${fmtDate(grant.deadline)} · ${relDays(grant.deadline)}` : deadlineLabel(grant)],
          ['Where', grant.geography || placeLabel(grant.countries, countries)],
          [grant.curated ? 'Team fit' : 'Fit', grant.fit || (grant.score != null ? `${grant.score} / 100` : '—')],
        ].map(([k, v]) => (
          <div key={k} className="bg-white border border-gray-200 rounded-xl p-3">
            <div className="text-xs text-gray-500">{k}</div>
            <div className="font-medium text-gray-900 mt-0.5 text-[15px] line-clamp-3" title={String(v)}>{v}</div>
          </div>
        ))}
      </div>

      <Card>
        <CardHeader title="Summary" />
        <p className="text-[15px] text-gray-700 leading-relaxed">{grant.summary || 'No summary yet.'}</p>
        {grant.deadline_text && grant.deadline_text !== deadlineLabel(grant) && <p className="text-sm text-gray-500 mt-3">Deadline note: {grant.deadline_text}</p>}
        {grant.sector && <p className="text-sm text-gray-500 mt-1">Sector: {grant.sector}</p>}
        {(grant.eligible_as || grant.eligibility || grant.requirements) && (
          <div className="grid md:grid-cols-2 gap-4 mt-4">
            <div>
              <SectionLabel>Eligible as</SectionLabel>
              <p className="text-[15px] text-gray-700 mt-1.5 whitespace-pre-line">{grant.eligible_as || grant.eligibility || '—'}</p>
            </div>
            <div>
              <SectionLabel>Key requirements / notes</SectionLabel>
              <p className="text-[15px] text-gray-700 mt-1.5 whitespace-pre-line">{grant.requirements || '—'}</p>
            </div>
          </div>
        )}
        {grant.themes?.length ? (
          <div className="flex flex-wrap gap-1.5 mt-4">
            {grant.themes.map((th: string) => (
              <Badge key={th} className="bg-gray-100 text-gray-700">{th}</Badge>
            ))}
          </div>
        ) : null}
      </Card>

      {grant.curated && (
        <Card>
          <CardHeader title="Team notes" subtitle="Internal: approach, contacts, past grantees, open questions" right={notes !== (grant.notes || '') ? <Button variant="primary" className="h-9" onClick={() => saveGrant({ notes })}>Save notes</Button> : undefined} />
          <TextArea rows={Math.min(14, Math.max(4, notes.split('\n').length + 1))} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Suggested approach, focus areas, past grantees, contacts…" />
        </Card>
      )}

      {!grant.curated && (
      <Card>
        <CardHeader title="Suitability" subtitle={isScout(grant) ? "Gemini's rating, calibrated on how the team rated past opportunities and the Org Context page" : 'Scored by Gemini against the Org Context page (past work, strengths, geographies)'} right={grant.fit ? <FitBadge g={grant} /> : <Badge className={tone.cls}>{tone.label}</Badge>} />
        <div className="flex gap-5 items-start">
          <ScoreRing score={grant.score} />
          <div className="flex-1 text-[15px] text-gray-700">{grant.score_reason || 'Not scored yet. Scores appear after the next grants run with a Gemini key.'}</div>
        </div>
        {(grant.strengths?.length || grant.weaknesses?.length) ? (
          <div className="grid md:grid-cols-2 gap-4 mt-4">
            <div>
              <SectionLabel>Strengths</SectionLabel>
              <ul className="mt-2 space-y-1.5">
                {(grant.strengths || []).map((s: string) => (
                  <li key={s} className="flex gap-2 text-[15px] text-gray-700"><Icon name="checkCircle" size={17} className="text-green-600 mt-0.5 shrink-0" />{s}</li>
                ))}
              </ul>
            </div>
            <div>
              <SectionLabel>Weaknesses / gaps</SectionLabel>
              <ul className="mt-2 space-y-1.5">
                {(grant.weaknesses || []).map((s: string) => (
                  <li key={s} className="flex gap-2 text-[15px] text-gray-700"><Icon name="alert" size={17} className="text-amber-600 mt-0.5 shrink-0" />{s}</li>
                ))}
              </ul>
            </div>
          </div>
        ) : null}
      </Card>
      )}

      <Card>
        <CardHeader title="Pursuit" subtitle="Assign a POC, set the status, and plan the checkpoints to the decision" />
        <div className="grid md:grid-cols-2 gap-4 mb-4">
          <Field label="POC">
            <Select value={t.assignee || ''} onChange={(v) => save({ assignee: v || null, status: v && t.status === 'watching' ? 'pursuing' : t.status })} placeholder="Unassigned" options={peopleOptions(people, t.assignee, true)} />
          </Field>
          <Field label="Status">
            <Select value={t.status} onChange={(v) => save({ status: v as GrantTracking['status'] })} options={STATUS.map((s) => ({ value: s.value, label: s.label }))} />
          </Field>
        </div>
        <div className="border-t border-gray-100 pt-4">
          <Checkpoints
            key={grant.id}
            items={checkpoints}
            table="grant_checkpoints"
            base={{ grant_id: grant.id }}
            onProgress={() => { if (!tracking) save({ status: t.status === 'watching' ? 'pursuing' : t.status }); }}
            suggestions={['Concept note', 'Full proposal', 'Submission', 'Review', 'Decision']}
            hint="Add checkpoints with a target date, owner and what needs doing — e.g. concept note, proposal, submission, review."
          />
        </div>
        {!tracking && <p className="text-xs text-gray-500 mt-3">Nothing saved yet. Any change above starts tracking this call.</p>}
      </Card>

      <Attachments entityType="grant" entityId={grant.id} subtitle="Concept notes, budgets, eligibility letters, partner LOIs" />
      <Comments entityType="grant" entityId={grant.id} />
      <div className="flex justify-end">
        {/^https?:\/\/.+\..+/.test(grant.url) && <Button icon="external" onClick={() => window.open(grant.url, '_blank', 'noreferrer')}>Open original call</Button>}
      </div>
      {editing && <GrantForm grant={grant} countries={countries} onClose={() => setEditing(false)} onSaved={() => setEditing(false)} />}
    </Drawer>
  );
}

/* ---------------- Add / edit an opportunity ---------------- */

function GrantForm({ grant, countries, onClose, onSaved }: { grant?: Grant; countries: Country[]; onClose: () => void; onSaved: (id: string) => void }) {
  const me = useMe();
  const [g, setG] = useState<Partial<Grant>>(grant || { curated: true, countries: ['GLOBAL'] });
  const [err, setErr] = useState<string | null>(null);
  const set = (patch: Partial<Grant>) => setG({ ...g, ...patch });
  const save = async () => {
    if (!g.title?.trim() || !g.funder?.trim()) return setErr('Funder and opportunity name are needed.');
    const id = grant?.id || pipelineId(g.funder!, g.title!);
    const deadline = g.deadline || parseDeadline(g.deadline_text) || null;
    const row: Grant = {
      ...(grant || {}),
      id, title: g.title!.trim(), funder: g.funder!.trim(), summary: g.summary || '', amount_text: g.amount_text || null, amount_usd: grant?.amount_usd ?? null,
      deadline, deadline_text: g.deadline_text || null, sector: g.sector || null, fit: g.fit || null, score: fitScore(g.fit) ?? grant?.score ?? null,
      score_reason: g.fit ? `Team rating: ${g.fit}` : grant?.score_reason, eligible_as: g.eligible_as || null, eligibility: g.eligible_as || grant?.eligibility || undefined,
      requirements: g.requirements || undefined, geography: g.geography || null, countries: parseCountries(g.geography, countries), url: g.url || 'https://',
      notes: g.notes || null, curated: true, source_id: grant?.source_id || 'manual', source_name: grant?.source_name || 'Team pipeline',
      fetched_at: grant?.fetched_at || new Date().toISOString(), added_by: grant?.added_by || me.email, updated_at: new Date().toISOString(),
    } as Grant;
    try {
      await db.upsert('grants' as any, row as any);
      onSaved(id);
    } catch (e: any) {
      setErr(e?.message || String(e));
    }
  };
  const input = (label: string, key: keyof Grant, placeholder = '') => (
    <Field label={label}><TextInput className="w-full" value={(g[key] as string) || ''} placeholder={placeholder} onChange={(e) => set({ [key]: e.target.value } as any)} /></Field>
  );
  return (
    <Modal open onClose={onClose} title={grant ? 'Edit opportunity' : 'Add an opportunity'} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" onClick={save}>Save</Button></>}>
      <div className="grid sm:grid-cols-2 gap-3">
        {input('Donor / funder', 'funder', 'e.g. Rockefeller Foundation + OpenAI')}
        {input('Opportunity name', 'title', 'e.g. Cities Deliver: AI Solutions…')}
        {input('Funding range', 'amount_text', 'e.g. $500K–$2M per grant')}
        {input('Deadline', 'deadline_text', 'e.g. 29 Nov 2026, or Rolling')}
        {input('Sector focus', 'sector', 'e.g. Healthcare (surveillance)')}
        {input('Geography focus', 'geography', 'e.g. Rwanda, Kenya, or Global')}
        <Field label="WAIG fit"><Select value={g.fit || ''} onChange={(v) => set({ fit: v })} placeholder="Not rated" options={FIT_OPTIONS.map((o) => ({ value: o, label: o }))} /></Field>
        {input('Eligible as', 'eligible_as', 'e.g. NPO or PLC')}
      </div>
      {input('Link', 'url', 'https://…')}
      <Field label="Brief description"><TextArea rows={3} value={g.summary || ''} onChange={(e) => set({ summary: e.target.value })} /></Field>
      <Field label="Key requirements / notes"><TextArea rows={3} value={g.requirements || ''} onChange={(e) => set({ requirements: e.target.value })} /></Field>
      {err && <p className="text-sm text-red-600">{err}</p>}
    </Modal>
  );
}


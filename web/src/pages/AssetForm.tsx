/** 1.4 Asset: add or edit, inside its customer. ?siteId= preselects the site. */
import { useEffect, useState, type FormEvent } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { api, ApiError, formatDate, getMeta, type AmcOption, type Asset, type AssetBrief, type CustomerDetailData, type Meta } from '../api';
import { useCan, useGoWithFlash } from '../App';
import { QuickSite } from '../components/QuickSite';
import { WarrantyBadge } from './AssetList';
import { withSaved } from '../options';
import { RecordShell } from '../components/RecordShell';

type Form = {
  siteId: string;
  category: string;
  erpnextItemCode: string;
  brand: string;
  modelNo: string;
  serialNo: string;
  locationDetail: string;
  parentAssetId: string;
  ipAddress: string;
  installedOn: string;
  erpnextSo: string;
  warrantyEnd: string;
  status: string;
  amcId: string;
  assetName: string;
  floorId: string;
  remarks: string;
};

const EMPTY: Form = {
  siteId: '', category: '', erpnextItemCode: '', brand: '', modelNo: '', serialNo: '', locationDetail: '',
  parentAssetId: '', ipAddress: '', installedOn: '', erpnextSo: '', warrantyEnd: '', status: 'Active', amcId: '',
  assetName: '', floorId: '', remarks: '',
};

function AssetFormInner() {
  const canSerials = useCan('Serial Number', 'read');
  const { customerId, assetId } = useParams();
  const [search] = useSearchParams();
  const editing = !!assetId;
  const go = useGoWithFlash();
  const detailUrl = `/customers/${customerId}/assets`;

  const [detail, setDetail] = useState<CustomerDetailData | null>(null);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [asset, setAsset] = useState<Asset | null>(null);
  const [siteAssets, setSiteAssets] = useState<AssetBrief[]>([]);
  const [floors, setFloors] = useState<{ id: number; name: string; isActive: boolean }[]>([]);
  const [amcOptions, setAmcOptions] = useState<AmcOption[]>([]);
  const [form, setForm] = useState<Form>({ ...EMPTY, siteId: search.get('siteId') ?? '' });
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const canAddSite = useCan('Site', 'create');
  // Open the new-site box straight away when the customer has no site yet
  const [newSite, setNewSite] = useState(false);
  useEffect(() => {
    if (detail && !editing && detail.sites.length === 0 && canAddSite) setNewSite(true);
  }, [detail, editing, canAddSite]);

  useEffect(() => {
    Promise.all([
      api<CustomerDetailData>('GET', `/customers/${customerId}`),
      getMeta(),
      api<AmcOption[]>('GET', `/customers/${customerId}/amc-options`),
      editing ? api<Asset>('GET', `/customers/${customerId}/assets/${assetId}`) : Promise.resolve(null),
    ])
      .then(([d, m, amcs, a]) => {
        setDetail(d);
        setMeta(m);
        setAmcOptions(amcs);
        if (a) {
          setAsset(a);
          setForm({
            siteId: String(a.siteId), category: a.category, erpnextItemCode: a.erpnextItemCode, brand: a.brand,
            modelNo: a.modelNo, serialNo: a.serialNo, locationDetail: a.locationDetail,
            parentAssetId: a.parentAssetId ? String(a.parentAssetId) : '', ipAddress: a.ipAddress,
            installedOn: a.installedOn ?? '', erpnextSo: a.erpnextSo, warrantyEnd: a.warrantyEnd ?? '', status: a.status,
            amcId: a.amcId ? String(a.amcId) : '',
            assetName: a.assetName ?? '', floorId: a.floorId ? String(a.floorId) : '', remarks: a.remarks ?? '',
          });
        }
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Could not load the page.'));
  }, [customerId, assetId, editing]);

  // Parent choices = assets on the chosen site
  useEffect(() => {
    if (!form.siteId) return setSiteAssets([]);
    api<AssetBrief[]>('GET', `/customers/${customerId}/sites/${form.siteId}/assets`)
      .then(setSiteAssets)
      .catch(() => setSiteAssets([]));
  }, [customerId, form.siteId]);

  // Floor choices = floors of the chosen site
  useEffect(() => {
    if (!form.siteId) return setFloors([]);
    api<{ id: number; name: string; isActive: boolean }[]>('GET', `/customers/${customerId}/sites/${form.siteId}/floors`)
      .then(setFloors)
      .catch(() => setFloors([]));
  }, [customerId, form.siteId]);

  const set = (key: keyof Form, value: string) => setForm((f) => ({ ...f, [key]: value }));

  const changeSite = (value: string) => setForm((f) => ({ ...f, siteId: value, parentAssetId: '', floorId: '' }));
  const fromDn = !!asset?.erpDnItem;
  const imported = !!asset && asset.source !== 'Manual';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setFields({});
    setError('');
    const body = {
      ...form,
      siteId: form.siteId ? Number(form.siteId) : null,
      parentAssetId: form.parentAssetId ? Number(form.parentAssetId) : null,
      amcId: form.amcId ? Number(form.amcId) : null,
      floorId: form.floorId ? Number(form.floorId) : null,
    };
    try {
      if (editing) await api('PUT', `/customers/${customerId}/assets/${assetId}`, body);
      else await api('POST', `/customers/${customerId}/assets`, body);
      go(detailUrl, { type: 'success', text: editing ? 'Asset updated.' : 'Asset added.' });
    } catch (err) {
      if (err instanceof ApiError) {
        setFields(err.fields);
        setError(err.message);
      } else setError('Could not reach the server.');
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!asset || !window.confirm(`Remove asset ${asset.assetCode}?`)) return;
    try {
      await api('DELETE', `/customers/${customerId}/assets/${assetId}`);
      go(detailUrl, { type: 'success', text: `Asset ${asset.assetCode} removed.` });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not remove the asset.');
    }
  };

  const a11y = (key: keyof Form) => ({
    id: key,
    className: fields[key] ? 'invalid' : undefined,
    'aria-invalid': !!fields[key],
    'aria-describedby': fields[key] ? `${key}-error` : undefined,
  });
  const err = (key: keyof Form) =>
    fields[key] ? (
      <p className="error" id={`${key}-error`}>
        {fields[key]}
      </p>
    ) : null;

  const text = (key: keyof Form, label: string, opts: { required?: boolean; placeholder?: string; max?: number; hint?: string; readOnly?: boolean } = {}) => (
    <div className="field">
      <label htmlFor={key}>
        {label} {opts.required && <span className="req">*</span>}
      </label>
      <input type="text" maxLength={opts.max ?? 80} placeholder={opts.placeholder} value={form[key]} readOnly={opts.readOnly} title={opts.readOnly ? 'From the ERPNext Delivery Note' : undefined} onChange={(e) => set(key, e.target.value)} {...a11y(key)} />
      {opts.hint && <p className="hint">{opts.hint}</p>}
      {err(key)}
    </div>
  );

  // Live warranty status, as the user types the date
  const liveWarranty = form.warrantyEnd && meta ? (form.warrantyEnd >= meta.today ? 'In warranty' : 'Expired') : null;
  const sites = detail?.sites.filter((s) => s.status === 'Active' || String(s.id) === String(asset?.siteId ?? '')) ?? [];
  const parentChoices = siteAssets.filter((a) => String(a.id) !== assetId);
  // Contracts covering the chosen site + category and in force (or the asset's current one)
  const inForce = (status: string) => status === 'Active' || status === 'Expiring' || status === 'Upcoming';
  const amcChoices = amcOptions.filter(
    (c) =>
      String(c.id) === String(asset?.amcId ?? '') ||
      (inForce(c.status) && c.siteIds.includes(Number(form.siteId)) && c.categories.includes(form.category)),
  );

  return (
    <>
      <div className="page-head">
        <div>
          <h2 className="section-title">{editing ? `Asset ${asset?.assetCode ?? ''}` : 'Add asset'}</h2>
        </div>
        {editing && asset && (
          <button type="button" className="link-btn text-error" onClick={remove}>
            Remove asset
          </button>
        )}
      </div>

      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      {!editing && (
        <p className="muted small">Saved in HelpDesk Pro only. Nothing is sent to ERPNext.</p>
      )}

      {editing && asset && asset.children.length > 0 && (
        <div className="card">
          <h2>Connected under this asset ({asset.children.length})</h2>
          <ul className="plain-list">
            {asset.children.map((c) => (
              <li key={c.id}>
                <Link to={`/customers/${customerId}/assets/${c.id}/edit`} className="mono">
                  {c.assetCode}
                </Link>{' '}
                {c.category} · {c.brand} {c.modelNo} {c.locationDetail && <span className="muted">· {c.locationDetail}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {editing && asset?.erpDeliveryNote && (
        <div className="card asset-erp">
          <h2>
            From ERPNext Delivery Note <span className="badge badge-grey">read-only</span>
          </h2>
          <dl className="kv">
            <dt>Delivery Note</dt>
            <dd className="mono">{asset.erpDeliveryNote}</dd>
            <dt>Delivered</dt>
            <dd>
              {formatDate(asset.deliveryDate)}
              {asset.deliveredQty !== null && ` · Qty ${Number(asset.deliveredQty)} ${asset.uom}`}
            </dd>
            <dt>Item</dt>
            <dd>
              <span className="mono">{asset.erpnextItemCode}</span> {asset.itemName}
              {asset.itemGroup && <span className="muted"> · {asset.itemGroup}</span>}
            </dd>
            {asset.description && asset.description !== asset.itemName && (
              <>
                <dt>Description</dt>
                <dd className="small">{asset.description.replace(/<[^>]+>/g, ' ')}</dd>
              </>
            )}
            {asset.batchNo && (
              <>
                <dt>Batch</dt>
                <dd className="mono">{asset.batchNo}</dd>
              </>
            )}
            {asset.erpProject && (
              <>
                <dt>Project</dt>
                <dd>
                  {asset.projectName ? `${asset.projectName} ` : ''}
                  <span className="mono muted">{asset.erpProject}</span>
                </dd>
              </>
            )}
            <dt>Last read</dt>
            <dd className="small muted">{asset.erpSyncedAt ? new Date(asset.erpSyncedAt).toLocaleString('en-IN') : '—'}</dd>
          </dl>
          <p className="hint">These come from ERPNext and refresh on each import. Everything in the form below is managed here and is never overwritten by the import.</p>
        </div>
      )}

      <form className="card form" onSubmit={submit} noValidate>
        {newSite && (
          <QuickSite
            customerId={customerId!}
            meta={meta}
            onCancel={() => setNewSite(false)}
            onSaved={(site) => {
              setDetail((d) => (d ? { ...d, sites: [...d.sites, { ...site, zone: '', contactName: null, assetsCount: 0 }] } : d));
              changeSite(String(site.id));
              setNewSite(false);
            }}
          />
        )}
        <div className="field-row">
          <div className="field">
            <label htmlFor="siteId">
              Site <span className="req">*</span>
            </label>
            <select
              value={newSite ? '__new' : form.siteId}
              onChange={(e) => {
                if (e.target.value === '__new') return setNewSite(true);
                setNewSite(false);
                changeSite(e.target.value);
              }}
              {...a11y('siteId')}
            >
              <option value="">{sites.length ? 'Choose…' : 'No sites yet'}</option>
              {sites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.siteName} ({s.siteCode}){s.status === 'Inactive' ? ' – Inactive' : ''}
                </option>
              ))}
              {canAddSite && <option value="__new">+ New site…</option>}
            </select>
            {err('siteId')}
            {detail && sites.length === 0 && !newSite && (
              canAddSite ? (
                <button type="button" className="link-btn add-inline" onClick={() => setNewSite(true)}>
                  + Add the customer&apos;s first site here
                </button>
              ) : (
                <p className="hint">This customer has no sites. Ask someone who can add sites.</p>
              )
            )}
          </div>
          <div className="field">
            <label htmlFor="category">
              Category <span className="req">*</span>
            </label>
            <select value={form.category} onChange={(e) => set('category', e.target.value)} {...a11y('category')}>
              <option value="">Choose…</option>
              {withSaved(meta?.assetCategories, form.category, editing).map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
            {err('category')}
          </div>
        </div>

        {text('assetName', 'Asset Name', { max: 200, placeholder: imported ? asset?.itemName : 'e.g. Main gate camera', hint: imported ? 'Starts as the ERPNext item name. Change it here as you like.' : undefined })}

        <div className="field-row">
          {text('brand', 'Brand', { required: !imported, placeholder: 'e.g. Hikvision', hint: imported && !form.brand ? 'Not in ERPNext. Fill in when known.' : undefined })}
          {text('modelNo', 'Model No.', { required: !imported, placeholder: 'e.g. DS-2CD1023G0' })}
        </div>

        <div className="field-row">
          {text('serialNo', 'Serial No.', { hint: fromDn ? 'From the ERPNext Delivery Note.' : 'Unique per brand. Leave empty if not known.', readOnly: fromDn })}
          {text('erpnextItemCode', 'ERPNext Item Code', { max: 140, readOnly: fromDn })}
        </div>
        {canSerials && form.serialNo.trim() && (
          <p className="hint">
            <Link to={`/serials/${encodeURIComponent(form.serialNo.trim())}`}>Verify this serial number in ERPNext: sale, delivery and warranty ↗</Link>
          </p>
        )}

        <div className="field-row">
          <div className="field">
            <label htmlFor="floorId">Floor</label>
            <select value={form.floorId} onChange={(e) => set('floorId', e.target.value)} disabled={!form.siteId} {...a11y('floorId')}>
              <option value="">{!form.siteId ? 'Choose a site first' : floors.length ? '— Not set —' : 'No floors set for this site'}</option>
              {floors
                .filter((f) => f.isActive || String(f.id) === form.floorId)
                .map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
            </select>
            {err('floorId')}
          </div>
          {text('locationDetail', 'Installation Location', { max: 200, placeholder: 'e.g. Block A, gate 3, rack 2' })}
        </div>

        <div className="field-row">
          <div className="field">
            <label htmlFor="parentAssetId">Parent Asset</label>
            <select value={form.parentAssetId} onChange={(e) => set('parentAssetId', e.target.value)} disabled={!form.siteId} {...a11y('parentAssetId')}>
              <option value="">— None —</option>
              {parentChoices.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.assetCode} · {a.category} · {a.brand} {a.modelNo}
                </option>
              ))}
            </select>
            <p className="hint">e.g. the NVR a camera is connected to. Same site only.</p>
            {err('parentAssetId')}
          </div>
          {text('ipAddress', 'IP Address', { max: 45, placeholder: 'e.g. 192.168.1.64', hint: 'For network devices.' })}
        </div>

        <div className="field-row">
          <div className="field">
            <label htmlFor="installedOn">Installation Date</label>
            <input type="date" max={meta?.today} value={form.installedOn} onChange={(e) => set('installedOn', e.target.value)} {...a11y('installedOn')} />
            {err('installedOn')}
          </div>
          {text('erpnextSo', 'ERPNext Sales Order', { max: 140, placeholder: 'Order it was supplied under', readOnly: fromDn })}
        </div>

        <div className="field-row">
          <div className="field">
            <label htmlFor="warrantyEnd">Warranty End</label>
            <input type="date" min={form.installedOn || undefined} value={form.warrantyEnd} onChange={(e) => set('warrantyEnd', e.target.value)} {...a11y('warrantyEnd')} />
            <p className="hint">
              Warranty status: <WarrantyBadge status={liveWarranty} /> {form.warrantyEnd && `(ends ${formatDate(form.warrantyEnd)})`}
            </p>
            {err('warrantyEnd')}
          </div>
          <div className="field">
            <label htmlFor="status">Status</label>
            <select value={form.status} onChange={(e) => set('status', e.target.value)} {...a11y('status')}>
              {withSaved(meta?.assetStatuses ?? ['Active'], form.status, editing).map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
            {err('status')}
          </div>
        </div>

        <div className="field">
          <label htmlFor="amcId">AMC Contract</label>
          <select value={form.amcId} onChange={(e) => set('amcId', e.target.value)} disabled={!form.siteId || !form.category} {...a11y('amcId')}>
            <option value="">— Not under AMC —</option>
            {amcChoices.map((c) => (
              <option key={c.id} value={c.id}>
                {c.contractNo} · {formatDate(c.startDate)} – {formatDate(c.endDate)} · {c.status}
              </option>
            ))}
          </select>
          <p className="hint">
            {!form.siteId || !form.category
              ? 'Choose the site and category first.'
              : amcChoices.length
                ? 'Only contracts covering this site and category are listed.'
                : 'No contract in force covers this site and category.'}
          </p>
          {err('amcId')}
        </div>

        <div className="field">
          <label htmlFor="remarks">Internal Remarks</label>
          <textarea id="remarks" rows={3} maxLength={2000} value={form.remarks} onChange={(e) => set('remarks', e.target.value)} className={fields.remarks ? 'invalid' : undefined} />
          {err('remarks')}
        </div>

        <div className="form-actions">
          <button type="submit" className="btn" disabled={busy || !detail}>
            {busy ? 'Saving…' : editing ? 'Save changes' : 'Add asset'}
          </button>
          <Link to={detailUrl} className="link">
            Cancel
          </Link>
        </div>
      </form>
    </>
  );
}

/** Page with the form sidebar (Assigned To, files) and Comments / Activity. */
export function AssetForm() {
  const { assetId } = useParams();
  return (
    <RecordShell recordKey="asset" id={assetId ? Number(assetId) : null}>
      <AssetFormInner />
    </RecordShell>
  );
}

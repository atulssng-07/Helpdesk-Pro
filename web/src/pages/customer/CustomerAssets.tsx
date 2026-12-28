/** Customer tab 3: this customer's assets, with filters. */
import { useEffect, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, ApiError, formatDate, getMeta, type AssetList, type Meta } from '../../api';
import { WarrantyBadge } from '../AssetList';
import { useCustomer } from './CustomerLayout';
import { Can } from '../../App';

export function CustomerAssets() {
  const { data } = useCustomer();
  const { customer, sites } = data;
  const base = `/customers/${customer.id}`;

  const [params, setParams] = useSearchParams();
  const get = (k: string) => params.get(k) ?? '';
  const [list, setList] = useState<AssetList | null>(null);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [search, setSearch] = useState(get('q'));
  const [error, setError] = useState('');

  useEffect(() => {
    getMeta().then(setMeta).catch(() => undefined);
  }, []);

  const queryString = params.toString();
  useEffect(() => {
    const q = new URLSearchParams(queryString);
    q.set('customerId', String(customer.id));
    setList(null);
    api<AssetList>('GET', `/assets?${q}`)
      .then(setList)
      .catch((err) => setError(err instanceof ApiError ? err.message : 'Could not load assets.'));
  }, [queryString, customer.id]);

  const update = (changes: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changes)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    if (!('page' in changes)) next.delete('page');
    setParams(next);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    update({ q: search.trim() });
  };

  const siteId = get('siteId');
  const page = Number(get('page') || '1') || 1;

  return (
    <section className="card">
      <div className="card-head">
        <h2>Assets {list ? `(${list.total})` : ''}</h2>
        <Can doc="Asset" action="create">
          <Link to={`${base}/assets/new${siteId ? `?siteId=${siteId}` : ''}`} className="btn">
            Add asset
          </Link>
        </Can>
      </div>

      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      <form className="filters" onSubmit={submit}>
        <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name, item code, serial, DN, brand, location" aria-label="Search assets" />
        <select value={siteId} onChange={(e) => update({ siteId: e.target.value })} aria-label="Site">
          <option value="">All sites</option>
          {sites.map((s) => (
            <option key={s.id} value={s.id}>
              {s.siteName}
            </option>
          ))}
        </select>
        <select value={get('category')} onChange={(e) => update({ category: e.target.value })} aria-label="Category">
          <option value="">All categories</option>
          {meta?.optionsAll.assetCategories.map((c) => (
            <option key={c}>{c}</option>
          ))}
        </select>
        <select value={get('status')} onChange={(e) => update({ status: e.target.value })} aria-label="Status">
          <option value="">All statuses</option>
          {meta?.optionsAll.assetStatuses.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        {(list?.projects?.length ?? 0) > 0 && (
          <select value={get('project')} onChange={(e) => update({ project: e.target.value })} aria-label="Project">
            <option value="">All projects</option>
            {list!.projects!.map((p) => (
              <option key={p.name} value={p.name}>
                {p.projectName ? `${p.projectName} (${p.name})` : p.name}
              </option>
            ))}
            <option value="-">No project</option>
          </select>
        )}
        <label className="filter-date">
          <span className="muted small">Delivered</span>
          <input type="date" value={get('deliveredFrom')} onChange={(e) => update({ deliveredFrom: e.target.value })} aria-label="Delivered from" />
          <span className="muted small">to</span>
          <input type="date" value={get('deliveredTo')} onChange={(e) => update({ deliveredTo: e.target.value })} aria-label="Delivered to" />
        </label>
        <select value={get('source')} onChange={(e) => update({ source: e.target.value })} aria-label="Source">
          <option value="">Any source</option>
          <option value="dn">From ERPNext Delivery Note</option>
          <option value="manual">Added here</option>
        </select>
        <select value={get('warranty')} onChange={(e) => update({ warranty: e.target.value })} aria-label="Warranty">
          <option value="">Any warranty</option>
          <option value="in">In warranty</option>
          <option value="expired">Warranty expired</option>
          <option value="none">No warranty date</option>
        </select>
        <select value={get('amc')} onChange={(e) => update({ amc: e.target.value })} aria-label="AMC">
          <option value="">AMC: any</option>
          <option value="yes">Under AMC</option>
          <option value="no">Not under AMC</option>
        </select>
        <button type="submit" className="btn btn-secondary">
          Search
        </button>
        {queryString && (
          <Link to={`${base}/assets`} className="link">
            Clear
          </Link>
        )}
      </form>

      <div className="table-wrap">
        <table className="cust-assets">
          <thead>
            <tr>
              <th>Asset</th>
              <th>Item Code</th>
              <th>Serial No.</th>
              <th>Delivery Note</th>
              <th>Delivered</th>
              <th>Project</th>
              <th>Site · Location</th>
              <th>Status</th>
              <th>Warranty · AMC</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {!list && (
              <tr>
                <td colSpan={10} className="empty">
                  Loading…
                </td>
              </tr>
            )}
            {list?.items.length === 0 && (
              <tr>
                <td colSpan={10} className="empty">
                  {queryString ? 'No assets match these filters.' : 'No assets yet for this customer.'}
                </td>
              </tr>
            )}
            {list?.items.map((a) => (
              <tr key={a.id}>
                <td>
                  <Link to={`${base}/assets/${a.id}/edit`}>{a.assetName || a.itemName || [a.brand, a.modelNo].filter(Boolean).join(' ') || a.category}</Link>
                  <div className="sub">
                    <span className="mono">{a.assetCode}</span> · {a.category}
                    {(a.brand || a.modelNo) && (a.assetName || a.itemName) ? ` · ${[a.brand, a.modelNo].filter(Boolean).join(' ')}` : ''}
                    {a.parentCode && ` · under ${a.parentCode}`}
                  </div>
                </td>
                <td className="mono small">{a.erpnextItemCode || '—'}</td>
                <td className="mono">
                  {a.serialNo || (a.deliveredQty !== null ? <span className="muted">{`Qty ${Number(a.deliveredQty)} ${a.uom}`}</span> : '—')}
                </td>
                <td className="mono small">
                  {a.erpDeliveryNote ? (
                    list.erpUrl ? (
                      <a href={`${list.erpUrl.replace(/\/$/, '')}/app/delivery-note/${encodeURIComponent(a.erpDeliveryNote)}`} target="_blank" rel="noreferrer" title="Open in ERPNext">
                        {a.erpDeliveryNote}
                      </a>
                    ) : (
                      a.erpDeliveryNote
                    )
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
                <td className="small">{a.deliveryDate ? formatDate(a.deliveryDate) : <span className="muted">—</span>}</td>
                <td className="small">{a.erpProject ? (a.projectName ? <span title={a.erpProject}>{a.projectName}</span> : <span className="mono">{a.erpProject}</span>) : <span className="muted">—</span>}</td>
                <td>
                  {a.siteName}
                  {(a.floorName || a.locationDetail || a.ipAddress) && (
                    <div className="sub">
                      {[a.floorName, a.locationDetail].filter(Boolean).join(' · ')}
                      {(a.floorName || a.locationDetail) && a.ipAddress ? ' · ' : ''}
                      {a.ipAddress && <span className="mono">{a.ipAddress}</span>}
                    </div>
                  )}
                </td>
                <td>
                  <span className={`badge${a.status === 'Active' ? '' : a.status === 'Under repair' ? ' badge-amber' : ' badge-grey'}`}>{a.status}</span>
                </td>
                <td>
                  <WarrantyBadge status={a.warrantyStatus} />
                  {a.warrantyEnd && <div className="sub">{formatDate(a.warrantyEnd)}</div>}
                  {a.amcNo && a.amcId && (
                    <div className="sub mono">
                      <Link to={`${base}/amc/${a.amcId}`}>{a.amcNo}</Link>
                    </div>
                  )}
                </td>
                <td className="nowrap">
                  <Link to={`${base}/assets/${a.id}/edit`} className="link small">
                    View / Edit
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {list && list.pages > 1 && (
        <div className="step-links">
          {page > 1 && (
            <button type="button" className="link-btn" onClick={() => update({ page: String(page - 1) })}>
              ← Previous
            </button>
          )}
          <span className="muted">
            Page {list.page} of {list.pages} · {list.total} assets
          </span>
          {page < list.pages && (
            <button type="button" className="link-btn" onClick={() => update({ page: String(page + 1) })}>
              Next →
            </button>
          )}
        </div>
      )}
    </section>
  );
}

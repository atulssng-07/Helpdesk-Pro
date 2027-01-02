/**
 * Dedicated Fullscreen Office TV Recognition Display (/recognition-display).
 * Optimized for 1920x1080 landscape and 1080x1920 portrait displays + certificate printing.
 * ONLY displays published, consent-verified positive recognition awards.
 * NEVER exposes salaries, financial data, confidential reviews, or negative rankings.
 */
import { useEffect, useState } from 'react';
import { Award, Printer } from 'lucide-react';
import { api } from '../api';

type AwardItem = {
  id: number;
  employeeName: string;
  designation: string;
  department: string;
  imageUrl: string;
  awardType: string;
  category: string;
  periodLabel: string;
  reason: string;
};

export function RecognitionDisplay() {
  const [title, setTitle] = useState('Dreamzcraft Infomatics — Employee Recognition Wall');
  const [awards, setAwards] = useState<AwardItem[]>([]);
  const [index, setIndex] = useState(0);

  const load = () => {
    api<{ title: string; awards: AwardItem[] }>('GET', '/director/recognition/display')
      .then((res) => {
        setTitle(res.title);
        setAwards(res.awards);
      })
      .catch(() => undefined);
  };

  useEffect(() => {
    load();
    const refresh = setInterval(load, 5 * 60_000);
    return () => clearInterval(refresh);
  }, []);

  useEffect(() => {
    if (awards.length <= 1) return;
    const rot = setInterval(() => setIndex((i) => (i + 1) % awards.length), 8_000);
    return () => clearInterval(rot);
  }, [awards.length]);

  const current = awards[index % Math.max(1, awards.length)];

  return (
    <div
      style={{
        minHeight: '100vh',
        background: 'linear-gradient(135deg, #0b1f3a 0%, #1d4ed8 100%)',
        color: '#ffffff',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
        alignItems: 'center',
        padding: 32,
        textAlign: 'center',
        boxSizing: 'border-box',
      }}
    >
      <div style={{ maxWidth: 960, width: '100%' }}>
        <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 12, marginBottom: 16 }}>
          <Award size={40} aria-hidden="true" />
          <h1 style={{ margin: 0, fontSize: 'clamp(1.6rem, 3vw, 2.8rem)' }}>{title}</h1>
        </div>

        {current ? (
          <div
            style={{
              background: 'rgba(255,255,255,0.12)',
              borderRadius: 20,
              padding: '40px 28px',
              backdropFilter: 'blur(6px)',
              border: '1px solid rgba(255,255,255,0.22)',
            }}
          >
            <div style={{ fontSize: '1.1rem', letterSpacing: 1.5, textTransform: 'uppercase', opacity: 0.9 }}>
              {current.awardType} · {current.periodLabel}
            </div>
            <div style={{ fontSize: 'clamp(2rem, 5vw, 3.6rem)', fontWeight: 800, margin: '18px 0 8px' }}>
              {current.employeeName}
            </div>
            <div style={{ fontSize: 'clamp(1.1rem, 2vw, 1.5rem)', opacity: 0.92 }}>
              {current.designation} · {current.department}
            </div>
            {current.reason && (
              <p style={{ maxWidth: 680, margin: '24px auto 0', fontSize: '1.15rem', lineHeight: 1.5, opacity: 0.95 }}>
                “{current.reason}”
              </p>
            )}
            <div style={{ marginTop: 28, fontSize: '0.9rem', opacity: 0.75 }}>
              {index + 1} / {awards.length} · Approved positive recognition (consent verified)
            </div>
          </div>
        ) : (
          <div
            style={{
              background: 'rgba(255,255,255,0.12)',
              borderRadius: 20,
              padding: '48px 28px',
              border: '1px solid rgba(255,255,255,0.22)',
            }}
          >
            <h2 style={{ margin: '0 0 12px', fontSize: '1.8rem' }}>Celebrating Excellence Together</h2>
            <p style={{ margin: 0, fontSize: '1.1rem', opacity: 0.9 }}>
              No published awards yet. Awards appear here only after management approval and verified employee consent.
            </p>
          </div>
        )}

        <div style={{ marginTop: 24, display: 'flex', justifyContent: 'center', gap: 12 }}>
          <button
            type="button"
            className="btn btn-secondary btn-small"
            onClick={() => window.print()}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
          >
            <Printer size={15} aria-hidden="true" /> Print Certificate
          </button>
        </div>
      </div>
    </div>
  );
}

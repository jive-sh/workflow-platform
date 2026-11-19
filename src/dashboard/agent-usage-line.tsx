'use client';

/**
 * THE AGENTS' ACCOUNT, one row a limit: its name, what is used of it as a figure and a bar with its pace line marked, and
 * what stands beside it in words (`agent-usage.ts`). The bar only repeats the figure: nothing is told by it alone.
 */
import { limitDetail, readWords, usedWords, type AgentUsage } from './agent-usage';

export function AgentUsageLine({ usage, now }: { readonly usage: AgentUsage; readonly now: number }) {
  return (
    <section className="wp-usage" aria-label="What the agents' account has used">
      <div className="wp-chart-head">
        <span>Agent usage</span>
        <span className={usage.fault === null ? 'wp-mut' : 'wp-bad'}>{usage.fault ?? readWords(usage, now)}</span>
      </div>
      {usage.limits.map((l) => (
        <div key={l.label} className="wp-usage-limit">
          <div className="wp-usage-head"><span>{l.label}</span><strong>{usedWords(l)}</strong></div>
          <div className="wp-usage-bar" role="img" aria-label={`${usedWords(l)}${l.pacePercent === null ? '' : `, pace line at ${l.pacePercent.toFixed(1)}%`}`}>
            <span className="wp-usage-used" style={{ width: `${Math.min(100, Math.max(0, l.usedPercent))}%` }} />
            {l.pacePercent === null ? null : <span className="wp-usage-pace" style={{ left: `${Math.min(100, Math.max(0, l.pacePercent))}%` }} />}
          </div>
          <div className="wp-mut wp-usage-detail">{limitDetail(l, now)}</div>
        </div>
      ))}
    </section>
  );
}

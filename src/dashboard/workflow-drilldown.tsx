'use client';

/**
 * THE DRILL-DOWN'S BREADCRUMB: the workflows opened, top first, each a link back up (`drilldown.ts`). A workflow's own
 * steps are its graph's boxes (`workflow-dag.tsx`), each step that is a workflow a link one level down.
 */
import { Fragment, type ReactNode } from 'react';
import type { Crumb } from './drilldown';

/** The path opened, top first: every part but the last a link to its level, the last the page's title; `after` follows it. */
export function Breadcrumb({ crumbs, hrefOf, after }: { readonly crumbs: ReadonlyArray<Crumb>; readonly hrefOf: (path: ReadonlyArray<string>) => string; readonly after?: ReactNode }) {
  return (
    <nav className="wp-crumbs" aria-label="Workflows opened, top first">
      {crumbs.map((c, i) => (
        <Fragment key={c.path.join('/')}>
          {i === 0 ? null : <span className="wp-crumb-sep" aria-hidden="true">›</span>}
          {i === crumbs.length - 1 ? <span className="wp-crumb-here" aria-current="page">{c.name}</span> : <a href={hrefOf(c.path)}>{c.name}</a>}
        </Fragment>
      ))}
      {after}
    </nav>
  );
}

'use client';

/**
 * WHERE A PAGE IS, AND WHAT IT SHOWS (`drilldown.ts`). Alex, 2026-11-21: "i need to know what workflow I'm looking at and see
 * a breadcrumb back to the top level workflow". Two elements, the same at every depth: the path from the top-level workflow
 * down to this one, every part but the last a link, labelled as the path; and below it the page's title, the workflow
 * opened, by name. A workflow's own steps are its graph's boxes (`workflow-dag.tsx`), each step that is a workflow a link
 * one level down.
 */
import { Fragment, type ReactNode } from 'react';
import type { Crumb } from './drilldown';

/** The path opened, top first: every part but the last a link to its level, the last this page, said and not linked. */
export function Breadcrumb({ crumbs, hrefOf }: { readonly crumbs: ReadonlyArray<Crumb>; readonly hrefOf: (path: ReadonlyArray<string>) => string }) {
  return (
    <nav className="wp-crumbs" aria-label="Path from the top-level workflow">
      <span className="wp-crumbs-label">Path:</span>
      {crumbs.map((c, i) => (
        <Fragment key={c.path.join('/')}>
          {i === 0 ? null : <span className="wp-crumb-sep" aria-hidden="true">›</span>}
          {i === crumbs.length - 1 ? <span className="wp-crumb-here" aria-current="page">{c.name}</span> : <a href={hrefOf(c.path)}>{c.name}</a>}
        </Fragment>
      ))}
    </nav>
  );
}

/** The page's title: the workflow it shows, by name; `after` follows it (its source's link). */
export function WorkflowTitle({ name, after }: { readonly name: string; readonly after?: ReactNode }) {
  return <h2 className="wp-title">Workflow: {name}{after}</h2>;
}

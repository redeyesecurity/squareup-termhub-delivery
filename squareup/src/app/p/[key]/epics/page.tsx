import Link from 'next/link';
import { getProject } from '@/lib/model';
import { optionalScope, requireScope } from '@/lib/session';
import { PageHeader } from '@/components/IssueList';
import { EpicGrid, epicRows } from '@/components/Epics';
import { projectTabs } from '../tabs';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const scope = await optionalScope();
  return { title: `${key.toUpperCase()} epics` };
}

export default async function ProjectEpics({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const { scope } = await requireScope(`/p/${key}`);
  const project = (await getProject(key, scope))!;
  const epics = await epicRows(project.key);
  return (
    <div className="animate-rise">
      <PageHeader
        eyebrow={project.key}
        title="Epics"
        subtitle="Roll-up of everything hanging under each epic in this project."
        tabs={projectTabs(project.key, 'epics')}
        actions={<Link href={`/new?project=${project.key}&type=epic`} className="btn btn-primary">New epic</Link>}
      />
      <EpicGrid epics={epics} />
    </div>
  );
}

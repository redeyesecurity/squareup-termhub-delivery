import { notFound } from 'next/navigation';
import { getProject } from '@/lib/model';
import { requireScope } from '@/lib/session';

export default async function ProjectLayout({
  children, params,
}: { children: React.ReactNode; params: Promise<{ key: string }> }) {
  const { key } = await params;
  const { scope } = await requireScope(`/p/${key}`);
  // A guest asking for a project it was not added to gets the same answer as
  // one asking for a project that does not exist.
  const project = await getProject(key, scope);
  if (!project) notFound();
  return <>{children}</>;
}

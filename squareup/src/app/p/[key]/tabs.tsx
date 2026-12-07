export function projectTabs(key: string, active: string) {
  const k = key.toUpperCase();
  return [
    { href: `/p/${k}`, label: 'Overview', active: active === 'overview' },
    { href: `/p/${k}/board`, label: 'Board', active: active === 'board' },
    { href: `/p/${k}/backlog`, label: 'Backlog', active: active === 'backlog' },
    { href: `/p/${k}/sprints`, label: 'Sprints', active: active === 'sprints' },
    { href: `/p/${k}/epics`, label: 'Epics', active: active === 'epics' },
    { href: `/p/${k}/settings`, label: 'Settings', active: active === 'settings' },
  ];
}

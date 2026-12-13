// Real leaders as the directory shows them: lib/directory.ts's shape, with their pictures.
import { getLeadersWithTopics } from './queries';
import { headshotSrc } from './headshots';
import { headshotPosition } from './headshot-position';
import { toDirectoryLeader, type DirectoryLeader } from './directory';
import type { LeaderWithTopics } from './types';

export function directoryLeaderOf(leader: LeaderWithTopics): DirectoryLeader {
  return toDirectoryLeader(leader, { photo: headshotSrc(leader), photoPosition: headshotPosition(leader.slug) });
}

// Everyone on the site (in the preview, everyone the go-live makes public too), unordered.
export async function getDirectoryLeaders(): Promise<DirectoryLeader[]> {
  return (await getLeadersWithTopics()).map(directoryLeaderOf);
}

// The release pages of the public repository: one for each of its release tags that has none, with that version's
// notes from CHANGELOG.md, made with `gh` and the public repository's own token (the release job gives it).
import { section, withoutPage } from './version.ts';

/** Runs `gh` with these arguments; a test gives its own. */
export type Gh = (args: string[]) => { status: number; stdout: string; stderr: string };

/** Makes the missing pages, oldest first; stops at the first that fails and says why. `gh release` takes the
 * repository by --repo; `gh api` names it in its path and has no --repo. The tags are read through the API: git in the
 * job's checkout already sends the job's own token for github.com, and a second one is refused. */
export function releasePages(slug: string, changelog: string, gh: Gh): { made: string[]; problem?: string } {
  const made: string[] = [];
  const listed = gh(['release', 'list', '--repo', slug, '--json', 'tagName', '--jq', '.[].tagName', '--limit', '1000']);
  if (listed.status !== 0) return { made, problem: `cannot list its releases: ${listed.stderr.trim()}` };
  const tags = gh(['api', `repos/${slug}/git/matching-refs/tags/v`, '--paginate', '--jq', '.[].ref']);
  if (tags.status !== 0) return { made, problem: `cannot list its tags: ${tags.stderr.trim()}` };
  for (const tag of withoutPage(tags.stdout, listed.stdout.split('\n'))) {
    const version = tag.slice(1);
    const notes = section(changelog, version) ?? '';
    const page = gh([
      'release',
      'create',
      tag,
      '--repo',
      slug,
      '--verify-tag',
      '--title',
      `Tabrika ${version}`,
      '--notes',
      notes,
    ]);
    if (page.status !== 0) return { made, problem: `no release page for ${tag}: ${page.stderr.trim()}` };
    made.push(tag);
  }
  return { made };
}

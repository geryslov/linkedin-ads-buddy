import { describe, expect, it } from 'bun:test';
import { parsePosts } from './aiPosts';

const dana = { id: 'd', name: 'Dana Levi' };
const tom = { id: 't', name: 'Tom Gottlieb' };

describe('parsePosts', () => {
  it('splits posts, matches writers and keeps sources out of the text', () => {
    const { posts, appendix } = parsePosts(
      '# Vendor risk\n\n## Post 1: Hook\n\nWriter: Tom Gottlieb\n\nFirst post.\n\nSecond line.\n\n---\n\n**Post 2**\n**Writer: Dana**\nOther post.\n\n---\n\n## APPENDIX\nPost 1:\nhttps://a.example\nPost 2:\nhttps://b.example\n',
      [dana, tom],
    );
    expect(posts.map((p) => [p.writerId, p.content])).toEqual([['t', 'First post.\n\nSecond line.'], ['d', 'Other post.']]);
    expect(posts.map((p) => p.sources)).toEqual(['https://a.example', 'https://b.example']);
    expect(appendix).toContain('APPENDIX');
  });
  it('treats text with no markers as one post', () => {
    const { posts, appendix } = parsePosts('Just a post.', [dana]);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ content: 'Just a post.', writerId: 'd' });
    expect(appendix).toBeNull();
  });
  it('shares unlabelled posts between the writers', () => {
    expect(parsePosts('Post 1\nA\nPost 2\nB', [dana, tom]).posts.map((p) => p.writerId)).toEqual(['d', 't']);
  });
});

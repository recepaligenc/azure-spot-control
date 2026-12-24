import { mergeViewLists, type BoxOpDoc } from './box-operations.repo';

/** The Box operations view is two reads (all open + newest finished); they must join without a duplicate (W6-G). */
describe('mergeViewLists', () => {
  const op = (id: string, open: boolean) => ({ _id: id, open, state: open ? 'unknown' : 'completed' } as BoxOpDoc);
  it('an operation that finished between the two reads is listed once, as the finished result', () => {
    const merged = mergeViewLists([op('a', true), op('b', true)], [op('b', false), op('c', false)]);
    expect(merged.map((o) => `${o._id}:${o.open}`)).toEqual(['a:true', 'b:false', 'c:false']);
  });
  it('nothing in common: both lists, open first', () => {
    expect(mergeViewLists([op('a', true)], [op('c', false)]).map((o) => o._id)).toEqual(['a', 'c']);
  });
});

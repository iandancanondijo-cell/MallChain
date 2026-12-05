// In-memory stand-in for models/MallcoinSwap, used by mallpointsSwap.test.js.
// Lives in its own file because babel-plugin-jest-hoist forbids a jest.mock
// factory from closing over anything in the test module.
//
// It is not a passive store: the unique txHash index is real here, because that
// index IS the double-credit guard. A fake that accepted two rows with the same
// hash would let the suite pass while production rejected the second settle.
function makeSwapModel() {
  const rows = new Map();
  const claimed = new Map(); // txHash -> _id
  let seq = 0;

  const hydrate = (doc) => {
    doc.toJSON = function toJSON() {
      const { save, toJSON, ...rest } = this;
      return rest;
    };
    doc.save = jest.fn(async () => {
      rows.set(doc._id, doc);
      return doc;
    });
    return doc;
  };

  const matches = (doc, filter) =>
    Object.entries(filter || {}).every(([key, cond]) => {
      if (cond && typeof cond === 'object' && Array.isArray(cond.$in)) return cond.$in.includes(doc[key]);
      return doc[key] === cond;
    });

  const Model = {
    create: jest.fn(async (data) => {
      const doc = {
        _id: `swap-${++seq}`,
        status: 'quoted',
        txHash: null,
        blockHeight: null,
        creditError: null,
        rejectReason: null,
        settledAt: null,
        ...data,
      };
      rows.set(doc._id, doc);
      return hydrate(doc);
    }),
    findById: jest.fn(async (id) => (rows.has(id) ? hydrate(rows.get(id)) : null)),
    updateOne: jest.fn(async (filter, update) => {
      const doc = [...rows.values()].find((d) => matches(d, filter));
      if (!doc) return { matchedCount: 0, modifiedCount: 0 };
      const set = update.$set || {};
      if (set.txHash && claimed.has(set.txHash) && claimed.get(set.txHash) !== doc._id) {
        const err = new Error('E11000 duplicate key');
        err.code = 11000;
        throw err;
      }
      Object.assign(doc, set);
      if (set.txHash) claimed.set(set.txHash, doc._id);
      return { matchedCount: 1, modifiedCount: 1 };
    }),
    find: jest.fn((filter = {}) => {
      const out = {
        sort: () => out,
        limit: () => out,
        then: (resolve) => Promise.resolve([...rows.values()].filter((d) => matches(d, filter))).then(resolve),
      };
      return out;
    }),
    _rows: rows,
    _claimed: claimed,
  };
  return Model;
}

module.exports = { makeSwapModel };

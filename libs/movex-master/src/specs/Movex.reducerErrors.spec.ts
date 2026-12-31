import {
  Action,
  IOEvents,
  MovexReducer,
  SocketIOEmitter,
} from 'movex-core-util';
import { createServer } from 'http';
import { AddressInfo } from 'net';
import { Server } from 'socket.io';
import { io } from 'socket.io-client';
import {
  MovexMasterResource,
  MovexMasterServer,
  ConnectionToClient,
  createMasterContext,
  movexClientMasterOrchestrator,
} from 'movex-master';
import { MemoryMovexStore } from 'movex-store';
import { tillNextTick } from 'movex-specs-util';

type State = { count: number; secret: number };
type TestAction = Action<'increment'> | Action<'private'> | Action<'fail'>;
const initial = { count: 0, secret: 0 };
const context = createMasterContext();
const rid = 'counter:errors' as const;
const orchestrator = movexClientMasterOrchestrator();

afterEach(async () => {
  await orchestrator.unsubscribe();
});

const makeReducer =
  (): MovexReducer<State, TestAction> =>
  (state = initial, action) => {
    if (action.type === 'fail') throw new Error('internal reducer detail');
    if (action.type === 'increment')
      return { ...state, count: state.count + 1 };
    if (action.type === 'private')
      return { ...state, secret: state.secret + 1 };
    return state;
  };

test('local reducer exception is reported without emitting a failed action; subsequent dispatch works', async () => {
  const {
    clients: [client],
    $util,
  } = orchestrator.orchestrate({
    clientIds: ['sender'],
    reducer: makeReducer(),
    resourceType: 'counter',
  });
  const resource = await client.create(initial).resolveUnwrap();
  const bound = client.bind(resource.rid);
  await tillNextTick();
  const failed = jest.fn();
  bound.onDispatchError(failed);
  const emitted = jest.fn();
  $util.clientEmitters[0]._onEmitted(({ event }) => {
    if (event === 'emitActionDispatch') emitted();
  });

  bound.dispatch({ type: 'fail' });
  await tillNextTick();
  expect(failed).toHaveBeenCalledWith({
    phase: 'local',
    code: 'LocalReducerFailed',
  });
  expect(emitted).not.toHaveBeenCalled();
  expect(bound.getUnwrappedState()).toEqual(initial);

  bound.dispatch({ type: 'increment' });
  await tillNextTick();
  expect(bound.getUnwrappedState().count).toBe(1);
  expect(
    (await $util.getMasterPublicState(resource.rid).resolveUnwrap())[0].count
  ).toBe(1);
});

test('master rejection acknowledges exactly once, rolls back optimistic state, and does not broadcast', async () => {
  let reject = false;
  const normal = makeReducer();
  const reducer: MovexReducer<State, TestAction> = (state, action) => {
    if (reject && action.type === 'increment')
      throw new Error('private server error');
    return normal(state, action);
  };
  const {
    clients: [a, b],
    $util,
  } = orchestrator.orchestrate({
    clientIds: ['sender', 'peer'],
    reducer,
    resourceType: 'counter',
  });
  const resource = await a.create(initial).resolveUnwrap();
  const sender = a.bind(resource.rid);
  const peer = b.bind(resource.rid);
  await tillNextTick();

  const errors = jest.fn();
  sender.onDispatchError(errors);
  const ack = jest.fn();
  $util.clientEmitters[0]._onEmitAck(({ event, payload }) => {
    if (event === 'emitActionDispatch') ack(payload);
  });
  const forwarded = jest.fn();
  $util.clientEmitters[1].on('onFwdAction', forwarded);

  $util.pauseEmit();
  sender.dispatch({ type: 'increment' });
  await tillNextTick();
  expect(sender.getUnwrappedState().count).toBe(1);
  reject = true;
  $util.resumeEmit();
  await tillNextTick();
  expect(ack).toHaveBeenCalledTimes(1);
  expect(ack).toHaveBeenCalledWith({
    ok: false,
    err: true,
    val: 'ActionDispatchFailed',
  });
  expect(errors).toHaveBeenCalledWith({
    phase: 'master',
    code: 'ActionDispatchFailed',
  });
  expect(sender.getUnwrappedState()).toEqual(initial);
  expect(peer.getUnwrappedState()).toEqual(initial);
  expect(forwarded).not.toHaveBeenCalled();

  reject = false;
  sender.dispatch({ type: 'increment' });
  await tillNextTick();
  expect(sender.getUnwrappedState().count).toBe(1);
  expect(peer.getUnwrappedState().count).toBe(1);
});

test('throwing public reducer leaves no private patch in a paired dispatch', async () => {
  const store = new MemoryMovexStore({ counter: { [rid]: initial } });
  const master = new MovexMasterResource(makeReducer(), store);
  const before = await store.get(rid).resolveUnwrap();
  const result = await master
    .applyActionAndStateTransformer(
      rid,
      'sender',
      [{ type: 'private', isPrivate: true }, { type: 'fail' }],
      context
    )
    .resolve();
  expect(result.err).toBe(true);
  expect(await store.get(rid).resolveUnwrap()).toEqual(before);
  await master
    .applyActionAndStateTransformer(
      rid,
      'sender',
      { type: 'increment' },
      context
    )
    .resolveUnwrap();
  expect((await store.get(rid).resolveUnwrap()).state[0].count).toBe(1);
});

test('throwing reconciliation hook leaves both public state and patches unchanged', async () => {
  const reducer = makeReducer();
  reducer.$canReconcileState = () => {
    throw new Error('reconciliation failed');
  };
  const store = new MemoryMovexStore({ counter: { [rid]: initial } });
  const master = new MovexMasterResource(reducer, store);
  const before = await store.get(rid).resolveUnwrap();
  const result = await master
    .applyActionAndStateTransformer(
      rid,
      'sender',
      [{ type: 'private', isPrivate: true }, { type: 'increment' }],
      context
    )
    .resolve();
  expect(result.err).toBe(true);
  expect(await store.get(rid).resolveUnwrap()).toEqual(before);
  reducer.$canReconcileState = () => false;
  await master
    .applyActionAndStateTransformer(
      rid,
      'sender',
      { type: 'increment' },
      context
    )
    .resolveUnwrap();
});

test('throwing state transformer rejects before persisting an action or exposing a bad read', async () => {
  const reducer = makeReducer();
  const store = new MemoryMovexStore({ counter: { [rid]: initial } });
  const master = new MovexMasterResource(reducer, store);
  reducer.$transformState = () => {
    throw new Error('private transform details');
  };
  const result = await master
    .applyActionAndStateTransformer(
      rid,
      'sender',
      { type: 'increment' },
      context
    )
    .resolve();
  expect(result.err).toBe(true);
  expect((await store.get(rid).resolveUnwrap()).state[0]).toEqual(initial);
  expect(await master.getPublicState(rid, context).resolve()).toMatchObject({
    ok: false,
    err: true,
    val: 'ReducerExecutionFailed',
  });
  expect(
    await master.getClientSpecificResource(rid, 'sender', context).resolve()
  ).toMatchObject({ ok: false, err: true, val: 'ReducerExecutionFailed' });
  reducer.$transformState = (state) => state;
  await master
    .applyActionAndStateTransformer(
      rid,
      'sender',
      { type: 'increment' },
      context
    )
    .resolveUnwrap();
  expect((await store.get(rid).resolveUnwrap()).state[0].count).toBe(1);
});

test('memory store unlocks after an update callback throws', async () => {
  const store = new MemoryMovexStore({ counter: { [rid]: initial } });
  const result = await store
    .update(rid, () => {
      throw new Error('failed update');
    })
    .resolve();
  expect(result.err).toBe(true);
  const next = await store.updateState(rid, { count: 2 }).resolveUnwrap();
  expect(next.state[0]).toEqual({ ...initial, count: 2 });
});

test('real Socket.IO acknowledgement contains only the safe error and accepts the next action', async () => {
  const store = new MemoryMovexStore({ counter: { [rid]: initial } });
  const master = new MovexMasterServer({
    counter: new MovexMasterResource(makeReducer(), store),
  });
  const http = createServer();
  const server = new Server(http);
  server.on('connection', (socket) => {
    master.addClientConnection(
      new ConnectionToClient<
        State,
        TestAction,
        'counter',
        Record<string, never>
      >(new SocketIOEmitter<IOEvents<State, TestAction, 'counter'>>(socket), {
        id: socket.id,
        info: {},
      })
    );
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const client = io(
    'http://127.0.0.1:' + (http.address() as AddressInfo).port,
    {
      transports: ['websocket'],
      reconnection: false,
    }
  );
  try {
    await new Promise<void>((resolve, reject) => {
      client.once('connect', resolve);
      client.once('connect_error', reject);
    });
    const failed = await new Promise((resolve) =>
      client.emit(
        'emitActionDispatch',
        { rid, action: { type: 'fail' } },
        resolve
      )
    );
    expect(failed).toEqual({
      ok: false,
      err: true,
      val: 'ActionDispatchFailed',
    });
    const next = await new Promise((resolve) =>
      client.emit(
        'emitActionDispatch',
        { rid, action: { type: 'increment' } },
        resolve
      )
    );
    expect(next).toMatchObject({ ok: true, val: { type: 'ack' } });
    expect((await store.get(rid).resolveUnwrap()).state[0].count).toBe(1);
  } finally {
    client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

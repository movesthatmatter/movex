import {
  NextStateGetter,
  GenericResourceType,
  ResourceIdentifier,
  MovexClient,
  CheckedState,
  ActionOrActionTupleFromAction,
  AnyAction,
  ToCheckedAction,
  CheckedReconciliatoryActions,
  ToPublicAction,
  MovexReducer,
  isMasterAction,
  GenericMasterAction,
  invoke,
  isAction,
  toResourceIdentifierStr,
  computeCheckedState,
  objectKeys,
  MovexMasterContext,
  globalLogsy,
} from 'movex-core-util';
import { AsyncErr, AsyncOk } from 'ts-async-results';
import type { MovexStatePatch, MovexStore, MovexStoreItem } from 'movex-store';
import {
  applyMovexStatePatches,
  getMovexStatePatch,
  getUuid,
  parseMasterAction,
} from './util';

const logsy = globalLogsy.withNamespace('[MovexMasterResource]');

// Optional reducer hooks can throw while serving reads as well as actions.
function guardComputation<T>(compute: () => T) {
  try {
    return new AsyncOk(compute());
  } catch (error) {
    logsy.error('Reducer computation failed', { error });
    return new AsyncErr('ReducerExecutionFailed' as const);
  }
}

/**
 * This Class works with a Resource Type (not Resource Identifier),
 * and thus is able to handle all resources of type at the same time,
 * b/c it runs on the backend (most likely, but it could also be run on the client)
 */
export class MovexMasterResource<
  TState,
  TAction extends AnyAction = AnyAction
> {
  constructor(
    private reducer: MovexReducer<TState, TAction>,
    private store: MovexStore<Record<string, MovexReducer<TState, TAction>>>
  ) {}

  private computeClientState(
    clientId: MovexClient['id'],
    item: MovexStoreItem<TState>,
    masterContext: MovexMasterContext
  ) {
    const patches = item.patches?.[clientId];
    if (patches) {
      return this.applyStateTransformer(
        computeCheckedState(this.mergeStatePatches(item.state[0], patches)),
        masterContext
      );
    }

    return this.applyStateTransformer(item.state, masterContext);
  }

  private applyStateTransformer(
    checkedState: CheckedState<TState>,
    masterContext: MovexMasterContext
  ): CheckedState<TState> {
    if (typeof this.reducer.$transformState === 'function') {
      return computeCheckedState(
        this.reducer.$transformState(checkedState[0], masterContext)
      );
    }

    return checkedState;
  }

  create<TResourceType extends GenericResourceType>(
    resourceType: TResourceType,
    resourceState: TState,
    resourceId?: string
  ) {
    return this.store.create(
      toResourceIdentifierStr({
        resourceType,
        resourceId: resourceId || getUuid(),
      }),
      resourceState
    );
  }

  private mergeStatePatches(state: TState, patches: MovexStatePatch<TState>[]) {
    return applyMovexStatePatches(
      state,
      patches.map((p) => p.patch)
    );
  }

  /**
   * Gets the Raw Item as saved in the store - NOT TO BE SENT TO THE CLIENT
   *
   * @param rid
   * @returns
   */
  private getStoreItem<TResourceType extends GenericResourceType>(
    rid: ResourceIdentifier<TResourceType>
  ) {
    return this.store.get(rid);
  }

  getSubscribers<TResourceType extends GenericResourceType>(
    rid: ResourceIdentifier<TResourceType>
  ) {
    return this.store.get(rid).map((r) => r.subscribers);
  }

  getPublicState<TResourceType extends GenericResourceType>(
    rid: ResourceIdentifier<TResourceType>,
    masterContext: MovexMasterContext
  ) {
    // TODO: Here probably should include the id!
    //   at this level or at the store level?
    // Sometime the state could have it's own id but not always and it should be given or not? :/
    return this.getStoreItem(rid)
      .map((r) => r.state)
      .flatMap((s) =>
        guardComputation(() => this.applyStateTransformer(s, masterContext))
      );
  }

  /**
   * This gets the public state or the client private state if
   *  there are any private state for the given clientId
   *
   * @param rid
   * @param clientId
   * @returns
   */
  getClientSpecificState<TResourceType extends GenericResourceType>(
    rid: ResourceIdentifier<TResourceType>,
    clientId: MovexClient['id'],
    masterContext: MovexMasterContext
  ) {
    return this.getClientSpecificResource(rid, clientId, masterContext).map(
      (s) => s.state
    );
  }

  /**
   * This gets the resource with the computed state for the current connected client
   *
   * @param rid
   * @param clientId
   */
  public getClientSpecificResource<TResourceType extends GenericResourceType>(
    rid: ResourceIdentifier<TResourceType>,
    clientId: MovexClient['id'],
    masterContext: MovexMasterContext
  ) {
    return this.store.get(rid, clientId).flatMap((item) =>
      guardComputation(() => ({
        ...item,
        state: this.computeClientState(clientId, item, masterContext),
      }))
    );
  }

  private computeStateForItemSubscribers<
    TResourceType extends GenericResourceType
  >(
    item: MovexStoreItem<TState, TResourceType>,
    masterContext: MovexMasterContext
  ) {
    return objectKeys(item.subscribers).reduce(
      (prev, nextClientId) => ({
        ...prev,
        [nextClientId]: this.computeClientState(
          nextClientId,
          item,
          masterContext
        ),
      }),
      {} as Record<MovexClient['id'], CheckedState<TState>>
    );
  }

  // This action gets applied both on the public and the private state
  // applyAction<TResourceType extends GenericResourceType>(
  //   rid: ResourceIdentifier<TResourceType>,
  //   clientId: MovexClient['id'],
  //   publicAction: ToPublicAction<TAction>
  // ): AsyncResult<MovexStoreItem<TState>, unknown>;
  // applyAction<TResourceType extends GenericResourceType>(
  //   rid: ResourceIdentifier<TResourceType>,
  //   clientId: MovexClient['id'],
  //   actionTuple: ActionTupleFrom<TAction>
  // ): AsyncResult<
  //   [privateState: MovexStoreItem<TState>, publicState: MovexStoreItem<TState>],
  //   unknown
  // >;
  // applyAction<TResourceType extends GenericResourceType>(
  //   rid: ResourceIdentifier<TResourceType>,
  //   clientId: MovexClient['id'],
  //   actionOrActionTuple: ActionOrActionTupleFromAction<TAction>
  // ): AsyncResult<
  //   | MovexStoreItem<TState>
  //   | [
  //       privateState: MovexStoreItem<TState>,
  //       publicState: MovexStoreItem<TState>
  //     ],
  //   unknown
  // >;

  applyActionAndStateTransformer<TResourceType extends GenericResourceType>(
    rid: ResourceIdentifier<TResourceType>,
    clientId: MovexClient['id'],
    actionOrActionTuple: ActionOrActionTupleFromAction<TAction>,
    masterContext: MovexMasterContext
  ) {
    type ForwardablePeerActions = {
      type: 'forwardable';
      byClientId: Record<MovexClient['id'], ToCheckedAction<TAction>>;
    };

    type ReconcilablePeerActions = {
      type: 'reconcilable';
      byClientId: Record<
        MovexClient['id'],
        CheckedReconciliatoryActions<TAction>
      >;
    };

    type PeerActions = ForwardablePeerActions | ReconcilablePeerActions;

    type ResponsePayload = {
      nextPublic: ToCheckedAction<TAction> & { wasMasterAction?: boolean };
      nextPrivate?: ToCheckedAction<TAction>;
      peerActions: PeerActions;
    };

    // Stage the reducer, its optional hooks and the response in the store's
    // update callback. If a computation throws, no intermediate public state
    // or private patch is committed. The memory store releases its lock on
    // both success and failure.
    let response: ResponsePayload;
    return this.store
      .update(rid, (resource) => {
        const prevState = resource.state[0];

        if (isAction(actionOrActionTuple)) {
          const publicAction = invoke(() => {
            if (isMasterAction(actionOrActionTuple)) {
              return {
                wasMasterAction: true,
                action: parseMasterAction(
                  actionOrActionTuple as GenericMasterAction,
                  masterContext
                ) as TAction,
              };
            }
            return { action: actionOrActionTuple };
          });
          // Preserve updateState's shallow merge semantics.
          const state = computeCheckedState({
            ...prevState,
            ...this.reducer(prevState, publicAction.action),
          });
          const transformed = this.applyStateTransformer(state, masterContext);
          response = {
            nextPublic: {
              checksum: transformed[1],
              action: publicAction.action,
              wasMasterAction: publicAction.wasMasterAction,
            },
            peerActions: {
              type: 'forwardable',
              byClientId: objectKeys(resource.subscribers).reduce(
                (prev, nextClientId) =>
                  nextClientId === clientId
                    ? prev
                    : {
                        ...prev,
                        [nextClientId]: {
                          checksum: transformed[1],
                          action: publicAction.action,
                        },
                      },
                {} as ForwardablePeerActions['byClientId']
              ),
            },
          };
          return { ...resource, state };
        }

        const [privateAction, publicAction] = actionOrActionTuple;
        const privatePatch = getMovexStatePatch(
          prevState,
          this.reducer(prevState, privateAction)
        );
        const nextItem = {
          ...resource,
          patches: {
            ...resource.patches,
            [clientId]: [
              ...(resource.patches?.[clientId] || []),
              { action: privateAction, patch: privatePatch },
            ],
          },
        };

        // Compute the sender's private view before the public update, as before.
        const nextPrivateState = this.computeClientState(
          clientId,
          nextItem,
          masterContext
        );
        const nextPublicState = computeCheckedState({
          ...prevState,
          ...this.reducer(prevState, publicAction),
        });
        const updatedItem = { ...nextItem, state: nextPublicState };
        const stateBySubscribersId = this.computeStateForItemSubscribers(
          updatedItem,
          masterContext
        );

        if (this.reducer.$canReconcileState?.(nextPublicState[0])) {
          const prevPatchesByClientId = nextItem.patches;
          const allPatches = Object.values(prevPatchesByClientId).reduce(
            (prev, next) => [...prev, ...next],
            [] as MovexStatePatch<TState>[]
          );
          const mergedState = this.mergeStatePatches(
            nextPublicState[0],
            allPatches
          );
          const state = computeCheckedState(
            this.reducer(mergedState, privateAction)
          );
          const checkedReconciliatoryActionsByClientId = objectKeys(
            prevPatchesByClientId
          ).reduce((accum, nextClientId) => {
            const { [nextClientId]: _, ...peersPrevPatchesByClientId } =
              prevPatchesByClientId;
            const actions = objectKeys(peersPrevPatchesByClientId).reduce(
              (prev, nextPeerId) => [
                ...prev,
                ...peersPrevPatchesByClientId[nextPeerId].map(
                  (p) =>
                    ({
                      ...p.action,
                      isPrivate: undefined,
                    } as ToPublicAction<TAction>)
                ),
              ],
              [] as ToPublicAction<TAction>[]
            );
            return {
              ...accum,
              [nextClientId]: { actions, finalChecksum: state[1] },
            };
          }, {} as ReconcilablePeerActions['byClientId']);
          response = {
            nextPublic: { checksum: state[1], action: publicAction },
            nextPrivate: { checksum: state[1], action: privateAction },
            peerActions: {
              type: 'reconcilable',
              byClientId: checkedReconciliatoryActionsByClientId,
            },
          };
          return { ...updatedItem, state, patches: undefined };
        }

        response = {
          nextPublic: { checksum: nextPublicState[1], action: publicAction },
          nextPrivate: { checksum: nextPrivateState[1], action: privateAction },
          peerActions: {
            type: 'forwardable',
            byClientId: objectKeys(stateBySubscribersId).reduce(
              (prev, nextClientId) =>
                nextClientId === clientId
                  ? prev
                  : {
                      ...prev,
                      [nextClientId]: {
                        action: publicAction,
                        checksum: stateBySubscribersId[nextClientId][1],
                        _state: stateBySubscribersId[nextClientId][0],
                      },
                    },
              {} as ForwardablePeerActions['byClientId']
            ),
          },
        };
        return updatedItem;
      })
      .map(() => response);
  }

  // TODO: The ResourceType could be generic, or given in the Class Generic
  // getUncheckedState<TResourceType extends GenericResourceType>(
  //   rid: ResourceIdentifier<TResourceType>
  // ) {
  //   return this.store.get(rid).map((s) => s.state[0]);
  // }

  private update<TResourceType extends GenericResourceType>(
    rid: ResourceIdentifier<TResourceType>,
    nextStateGetter: NextStateGetter<TState>
  ) {
    return this.store.updateState(rid, nextStateGetter);
  }

  addResourceSubscriber<TResourceType extends GenericResourceType>(
    rid: ResourceIdentifier<TResourceType>,
    subcriberId: MovexClient['id']
  ) {
    // TODO Optimization: The store could have the append/remove implemented so it doesn't do a round trip looking for prev
    return this.store
      .update(rid, (prev) => ({
        ...prev,
        subscribers: {
          ...prev.subscribers,
          [subcriberId]: {
            subscribedAt: new Date().getTime(),
          },
        },
      }))
      .map((s) => s.subscribers);
  }

  removeResourceSubscriber<TResourceType extends GenericResourceType>(
    rid: ResourceIdentifier<TResourceType>,
    subcriberId: MovexClient['id']
  ) {
    // TODO Optimization: The store could have the append/remove implemented so it doesn't do a round trip looking for prev
    return this.store
      .update(rid, (prev) => {
        const { [subcriberId]: removed, ...rest } = prev.subscribers;

        return {
          ...prev,
          subscribers: rest,
        };
      })
      .map((s) => s.subscribers);
  }

  // updateUncheckedState<TResourceType extends GenericResourceType>(
  //   rid: ResourceIdentifier<TResourceType>,
  //   nextStateGetter: NextStateGetter<TState>
  // ) {
  //   return this.update(
  //     rid,
  //     isFunction(nextStateGetter)
  //       ? (prev) => computeCheckedState(nextStateGetter(prev[0]))
  //       : computeCheckedState(nextStateGetter)
  //   );
  // }

  // This to be called when destroying not used anymore in order to clean the update subscriptions
  // destroy() {
  //   // this.unsubscribers.forEach(invoke);
  // }
}

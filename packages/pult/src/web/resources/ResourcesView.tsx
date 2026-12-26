// TAS-1357: полный список ресурсов из шапки: по видам, поиск по имени,
// хостеру и проекту, суммы по валютам из totals, отдельно без цены.
// Клик по ресурсу открывает общую панель поверх; список остаётся на месте.
import { useMemo, useState } from "react";
import { Icon } from "../icons";
import { formatMoney, useResourcePanels } from "../resource";
import { offlineLabel, type PultStateResponse } from "../state";
import { buildResourcesModel } from "./model";

export type ResourcesViewProps = {
  state: PultStateResponse;
  phone: boolean;
  offlineSince?: number | null;
  onBack: () => void;
};

export function ResourcesView({ state, offlineSince = null, onBack }: ResourcesViewProps) {
  const [query, setQuery] = useState("");
  const { openResource, openCreate } = useResourcePanels();
  const now = useMemo(() => new Date(state.now), [state.now]);
  const model = useMemo(() => buildResourcesModel(state, query, now), [state, query, now]);

  return (
    <>
      <header className="top">
        <button className="back" type="button" aria-label="Назад" onClick={onBack}>
          <Icon name="arrow-left" size={20} />
        </button>
        <h1>
          Ресурсы <span className="num">{model.visible.length}</span>
        </h1>
        <button className="pill" type="button" onClick={() => openCreate({ replace: true })}>
          <Icon name="plus" size={16} />
          Добавить
        </button>
      </header>
      {offlineSince !== null ? (
        <p className="net" role="status">
          {offlineLabel(offlineSince)}
        </p>
      ) : null}
      <div className="tools">
        <label className="find">
          <Icon name="search" size={20} />
          <input
            name="q"
            type="search"
            placeholder="Найти"
            aria-label="Найти ресурс"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <p className="sum">
          <span className="num">В месяц</span>
          {model.amounts.map(({ currency, value }) => (
            <b key={currency}>{formatMoney(value, currency)}</b>
          ))}
          <span className="num">без цены {model.totals.withoutPrice}</span>
        </p>
      </div>
      <div className="groups">
        {model.groups.length > 0 ? (
          model.groups.map((group) => (
            <section key={group.kind}>
              <h2>
                {group.title} <span className="num">{group.items.length}</span>
              </h2>
              {group.items.map((item) => (
                <button
                  key={item.resource.id}
                  className="li"
                  type="button"
                  onClick={() => openResource(item.resource.id, { replace: true })}
                >
                  <span>{item.resource.name}</span>
                  <span className="num">
                    {item.dueText ? (
                      <span className="wh">
                        <span>{item.dueText}</span>
                        <span>{item.dateText}</span>
                      </span>
                    ) : (
                      item.caption
                    )}
                  </span>
                </button>
              ))}
            </section>
          ))
        ) : (
          <p className="none">Ничего не нашлось</p>
        )}
      </div>
    </>
  );
}

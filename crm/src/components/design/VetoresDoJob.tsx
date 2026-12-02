"use client";

import { useState } from "react";
import { Card } from "@/components/ui";
import type { AssetDetalhe } from "@/lib/design";
import { organizarVetores } from "./vetores";

const SELO = {
  A: { titulo: "Pronto para uso", classe: "bg-green-50 text-green-800" },
  B: { titulo: "Precisa de retoque", classe: "bg-amber-50 text-amber-800" },
  C: { titulo: "Refazer / redesenhar", classe: "bg-red-50 text-red-700" },
};
const XADREZ = { background: "repeating-conic-gradient(#0000000d 0% 25%, transparent 0% 50%) 0 0 / 16px 16px" };

function Vetor({ asset, pequeno }: { asset: AssetDetalhe; pequeno?: boolean }) {
  const v = asset.vetor!;
  const rotulo = v.origem === "imagem_inteira" ? "Imagem inteira" : v.texto || v.tipo_elemento;
  return (
    <div className={`flex flex-col overflow-hidden rounded-xl border border-outline-variant/50 ${pequeno ? "w-40" : ""}`}>
      {/* SVG num <img> não executa script; a rota ainda manda CSP sandbox */}
      <div className="flex aspect-square items-center justify-center p-2" style={XADREZ}>
        <img src={asset.url} alt={rotulo} className="max-h-full max-w-full object-contain" />
      </div>
      <div className="space-y-1.5 p-2">
        <p className="truncate text-[13px] text-on-surface" title={rotulo}>
          {rotulo}
        </p>
        <div className="flex items-center gap-2">
          <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${SELO[v.classe].classe}`} title={SELO[v.classe].titulo}>
            {v.classe} · {v.nota}
          </span>
          <span className="flex gap-0.5">
            {v.cores.slice(0, 6).map((c) => (
              <span key={c} className="h-3 w-3 rounded-full border border-outline-variant/50" style={{ background: c }} title={c} />
            ))}
          </span>
        </div>
        <a href={asset.url} download={v.nome} className="flex items-center gap-1 text-[12px] font-semibold text-primary">
          <span className="material-symbols-outlined text-[16px]">download</span>
          Baixar SVG
        </a>
      </div>
    </div>
  );
}

const Grade = ({ lista }: { lista: AssetDetalhe[] }) => (
  <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
    {lista.map((a) => (
      <Vetor key={a.id} asset={a} />
    ))}
  </div>
);

export function VetoresDoJob({ status, assets }: { status: string | null; assets: AssetDetalhe[] }) {
  const [verBaixos, setVerBaixos] = useState(false);
  const v = organizarVetores(assets);
  const { contagem } = v;

  let vazio: string | null = null;
  if (!v.versao) {
    vazio =
      status === "PENDENTE"
        ? "Vetorizando as referências…"
        : status === "SEM_ELEMENTOS"
          ? "Não achei elementos para vetorizar."
          : status === "FALHOU"
            ? "A vetorização falhou. Reprocessar IA tenta de novo."
            : "Sem vetores. Use Reprocessar IA para vetorizar.";
  }

  const inteiras = v.inteiras.length > 0 && (
    <div className="space-y-2">
      <h4 className="text-[11px] text-on-surface-variant">Imagem inteira vetorizada</h4>
      <div className="flex flex-wrap gap-3">
        {v.inteiras.map((a) => (
          <Vetor key={a.id} asset={a} pequeno />
        ))}
      </div>
    </div>
  );

  return (
    <Card className="space-y-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-label-caps text-[11px] text-primary">Vetores</h3>
        <span className="text-[12px] text-on-surface-variant">
          {status === "PENDENTE" && v.versao > 0 && "Atualizando os vetores… · "}
          {status === "SEM_ELEMENTOS" && v.versao > 0 && "Nenhum elemento na última vetorização · "}
          {status === "FALHOU" && v.versao > 0 && "A última vetorização falhou · "}
          {v.versao > 0 && `${contagem.total} ${contagem.total === 1 ? "elemento" : "elementos"} · ${contagem.A} A · ${contagem.B} B`}
        </span>
      </div>
      {vazio && <p className="text-[13px] text-on-surface-variant">{vazio}</p>}
      {v.inteirasNoTopo && inteiras}
      {v.elementos.length > 0 && <Grade lista={v.elementos} />}
      {!v.inteirasNoTopo && inteiras}
      {v.baixos.length > 0 &&
        (verBaixos ? (
          <Grade lista={v.baixos} />
        ) : (
          <button type="button" onClick={() => setVerBaixos(true)} className="text-[12px] font-semibold text-primary">
            Mostrar {v.baixos.length} com nota baixa (C)
          </button>
        ))}
    </Card>
  );
}

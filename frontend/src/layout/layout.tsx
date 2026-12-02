import { Suspense, useEffect, useState } from "react";
import { Outlet, ScrollRestoration, useMatches } from "react-router-dom";
import { Menu } from "lucide-react";
import { Badge } from "@/components/badge";
import { Button } from "@/components/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "@/components/sheet";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/tooltip";
import type { PageHandle } from "@/routes";
import { useFilters } from "@/hooks/use-filters";
import { apiUrl, fetchCached } from "@/hooks/use-api";
import { DATASET, PAGES } from "@/routes/pages";
import { FilterBar } from "@/components/filter-bar";
import { Logo } from "@/components/logo";
import Sidebar, { NavLinks, SidebarFooter } from "./sidebar";

function MobileBar() {
  const [open, setOpen] = useState(false);

  return (
    <header className="sticky top-0 z-30 flex h-14 items-center gap-3 border-b border-line bg-surface/90 px-1 backdrop-blur nav:hidden">
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger asChild>
          <Button variant="ghost" size="icon" aria-label="Abrir menu">
            <Menu />
          </Button>
        </SheetTrigger>
        <SheetContent className="px-4 py-5.5">
          <SheetTitle asChild>
            <div className="mx-3 mt-1.75 mb-4">
              <Logo />
            </div>
          </SheetTitle>
          <SheetDescription className="sr-only">Navegação entre as análises</SheetDescription>
          <div className="flex-1 overflow-y-auto">
            <NavLinks onNavigate={() => setOpen(false)} />
          </div>
          <SidebarFooter />
        </SheetContent>
      </Sheet>
      <Logo />
    </header>
  );
}

/** Pílulas abaixo do subtítulo (mesmo visual dos `.filter` originais). */
function DatasetPills() {
  const pills = [
    { label: "Ano", value: DATASET.period, hint: "Ano de competência das AIHs carregadas na base." },
    { label: "Fonte", value: DATASET.source, hint: "Sistema de Informações Hospitalares do SUS." },
    { label: "Região", value: DATASET.region, hint: "Recorte geográfico dos dados importados." },
  ];

  return (
    <div className="flex flex-wrap gap-2">
      {pills.map(({ label, value, hint }) => (
        <Tooltip key={label}>
          <TooltipTrigger asChild>
            <Badge tabIndex={0} className="cursor-default">
              {label}: <strong className="text-ink">{value}</strong>
            </Badge>
          </TooltipTrigger>
          <TooltipContent>{hint}</TooltipContent>
        </Tooltip>
      ))}
    </div>
  );
}

/**
 * Pré-carrega, em segundo plano, o código e os dados (com os filtros
 * atuais) de todas as páginas, para a troca de página ser instantânea.
 * Espera um pouco para não disputar banda com a página aberta.
 */
function usePrefetchPages() {
  const { query } = useFilters();

  useEffect(() => {
    const timer = window.setTimeout(() => {
      for (const page of PAGES) {
        void page.load();
        fetchCached(apiUrl(page.endpoint, page.noFilters ? "" : query)).catch(() => {});
      }
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [query]);
}

/**
 * Rota pai de todas as páginas: menu lateral, cabeçalho e `<Outlet />`.
 * Título e subtítulo vêm do `handle` da rota ativa (ver routes/index.tsx).
 */
export default function Layout() {
  const matches = useMatches();
  const handle = matches[matches.length - 1]?.handle as PageHandle | undefined;
  usePrefetchPages();

  return (
    <div className="min-h-screen">
      <Sidebar />
      <MobileBar />

      <main className="px-4 py-5.5 sm:px-9.5 sm:py-8.5 nav:ml-60">
        <header className="mb-4">
          <h1 className="text-[28px] leading-tight font-extrabold tracking-[-1px] text-ink">
            {handle?.title}
          </h1>
          {handle?.subtitle && <p className="mt-1.25 text-[13px] text-muted">{handle.subtitle}</p>}
          <div className="mt-3.5">
            <DatasetPills />
          </div>
        </header>

        {/* Filtros globais: fixos no topo ao rolar, valem para todas as páginas que os usam. */}
        {handle?.noFilters ? (
          <div className="mb-5 border-b border-line" />
        ) : (
          <div className="sticky top-14 z-20 -mx-4 mb-5 border-b border-line bg-canvas/90 px-4 py-2.5 backdrop-blur sm:-mx-9.5 sm:px-9.5 nav:top-0">
            <FilterBar />
          </div>
        )}

        {/* As páginas são carregadas sob demanda (ver routes/pages.ts). */}
        <Suspense fallback={null}>
          <Outlet />
        </Suspense>
      </main>

      <ScrollRestoration />
    </div>
  );
}

# Guía para agentes — `certo` (emisor/portal base compartido)

## Rol en el ecosistema
`arqueon/certo` es el fork base de Certo (Open Badges 3.0 / W3C VC 2.0) que da servicio a **Microcredenciales UDGPlus** y sirve como fuente de mejoras técnicas transversales para **Potencia Común / Trama** (`arqueon/certo-trama`).

## Reglas obligatorias (Decisión 0011 y ADR 0029 / 0012)
- **Separación de marca:** mantener el núcleo neutro; los estilos, logos y textos propios de cada instancia viven fuera del núcleo (`udgplus/microcredenciales/diseno/` y `credenciales-comunitarias/marca/`).
- **Mejoras compartidas por rama + PR:** cambios transversales —como la verificación de credenciales externas (`ecdsa-sd-2023`, `verifier-core`, documentación de verificación, ADR 0029 en UDGPlus / ADR 0012 en Potencia Común)— se implementan aquí para luego propagarlos limpiamente a `certo-trama`, nunca copiando archivos manualmente.
- **Sin despliegues cruzados:** no desplegar ni modificar `vm-microcredenciales` ni `nas-btb` sin seguir el procedimiento y VoBo del repo coordinador correspondiente.
- **Precaución operativa:** scripts como `probar-permisos-certo.sh` no son de solo lectura (recompilan y reinician el backend).

## Flujo en Orca y memoria
- **Hindsight:** consultar/retener en `arq-udgplus` (y `arq-agentes` si el cambio es compartido con Potencia Común), sin secretos.
- **Git / `repos`:** trabajar en rama propia y hacer commit + push al terminar para sincronizar toda la flota.
- **Puertos por worktree:** `orca.yaml` + `scripts/orca-worktree.sh` reservan puertos únicos (Nuxt 3400-3499, Strapi 1500-1599); usa `bash scripts/orca-worktree.sh info`. La reserva está serializada con `flock` (directorio común de git); `archive` solo mata procesos propios verificados (pid, starttime, grupo/sesión y token).

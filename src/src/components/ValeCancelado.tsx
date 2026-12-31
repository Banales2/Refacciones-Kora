// El vale que se quiere usar está cancelado, y aquí mismo se le quita la
// cancelación.
//
// Antes los cancelados ni salían en la lista: quien tenía el papel en la mano
// no sabía por qué no aparecía, y había que dejar la recarga a medias, ir a la
// pestaña de vales, buscarlo entre los cancelados, regresarlo y volver a
// empezar. Al quitarla, la consulta de vales se refresca y el formulario que
// enseña este aviso sigue solo con el vale ya libre.
import { Alert, Button, Stack, Text } from '@mantine/core'
import { IconArchiveOff } from '@tabler/icons-react'
import { useArchivarVale } from '../hooks/useValesGasolina'
import type { ValeGasolina } from '../hooks/useValesGasolina'
import { usePermisos } from '../hooks/usePermisos'
import { formatFecha } from '../lib/formato'

export default function ValeCancelado({ vale, despues }: {
  vale: ValeGasolina
  /** Qué pasa al quitarla, si no es seguir con la recarga. */
  despues?: string
}) {
  const { puedeArchivarVale } = usePermisos()
  const restaurar = useArchivarVale()

  return (
    <Alert color="yellow" p="xs" icon={<IconArchiveOff size={16} />}>
      <Stack gap={6} align="flex-start">
        <Text size="sm">
          El vale <b>{vale.folio}</b> ({vale.conductor} · {vale.marca} {vale.modelo}) está cancelado
          {vale.archivado_en ? ` desde el ${formatFecha(vale.archivado_en)}` : ''}
          {vale.archivado_motivo ? `: “${vale.archivado_motivo}”` : ''}.
        </Text>
        {puedeArchivarVale(vale) ? (
          <>
            <Text size="xs" c="dimmed">
              Si el papel apareció, quítale la cancelación aquí. {despues ?? 'Sigues con la recarga sin salir.'}
            </Text>
            <Button
              size="xs" color="orange" loading={restaurar.isPending}
              onClick={() => restaurar.mutate({ id: vale.id, accion: 'restaurar' })}
            >
              Quitar la cancelación y usarlo
            </Button>
          </>
        ) : (
          <Text size="xs" c="dimmed">No puedes quitarle la cancelación: pídeselo a un editor o a un admin.</Text>
        )}
        {restaurar.error && <Text size="xs" c="red">{(restaurar.error as Error).message}</Text>}
      </Stack>
    </Alert>
  )
}

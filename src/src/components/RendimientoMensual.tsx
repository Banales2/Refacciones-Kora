// El promedio de km por litro de una unidad: el total y mes por mes, con los
// kilómetros y los litros de donde sale, para poder usarlo en otra cuenta.
// Cómo se mide: `rendimientoPorMes` en lib/recargas.
import { useMemo } from 'react'
import { Card, Group, ScrollArea, Stack, Table, Text } from '@mantine/core'
import { rendimientoPorMes } from '../lib/recargas'
import type { CargaMedible } from '../lib/recargas'
import { formatLitros, formatNum } from '../lib/formato'

const kmL = (n: number | null) => (n == null ? '—' : `${formatNum(n, 2)} km/L`)

export default function RendimientoMensual({ recargas }: { recargas: CargaMedible[] }) {
  const { meses, total, sinMedir } = useMemo(() => rendimientoPorMes(recargas), [recargas])

  return (
    <Card withBorder padding="sm">
      <Stack gap="xs">
        <Group justify="space-between" align="flex-start">
          <div>
            <Text size="xs" c="dimmed">Rendimiento promedio total</Text>
            <Text size="xl" fw={700}>{kmL(total.rendimiento)}</Text>
          </div>
          {total.rendimiento != null && (
            <Text size="xs" c="dimmed" ta="right">
              {formatNum(total.km)} km ÷ {formatLitros(total.litros)} L<br />
              {total.cargas} {total.cargas === 1 ? 'carga medida' : 'cargas medidas'}
            </Text>
          )}
        </Group>
        {total.rendimiento == null ? (
          <Text size="xs" c="dimmed">
            Hacen falta dos cargas seguidas con kilometraje para poder medirlo.
          </Text>
        ) : (
          <ScrollArea.Autosize mah={260}>
            <Table verticalSpacing={4}>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Mes</Table.Th>
                  <Table.Th ta="right">Kilómetros</Table.Th>
                  <Table.Th ta="right">Litros</Table.Th>
                  <Table.Th ta="right">Promedio</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {meses.map((m) => (
                  <Table.Tr key={m.key}>
                    <Table.Td>{m.label}</Table.Td>
                    <Table.Td ta="right">{m.cargas ? formatNum(m.km) : '—'}</Table.Td>
                    <Table.Td ta="right">{m.cargas ? formatLitros(m.litros) : '—'}</Table.Td>
                    <Table.Td ta="right" fw={600}>{kmL(m.rendimiento)}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          </ScrollArea.Autosize>
        )}
        <Text size="xs" c="dimmed">
          Kilómetros desde la carga anterior entre los litros cargados. Los litros son solo los de
          cargas que se pudieron medir.
          {sinMedir > 0 && ` ${sinMedir} no ${sinMedir === 1 ? 'entró' : 'entraron'}: a esa carga o a la anterior le falta el kilometraje, o el odómetro no avanzó, bajó o saltó más de 5,000 km.`}
        </Text>
      </Stack>
    </Card>
  )
}

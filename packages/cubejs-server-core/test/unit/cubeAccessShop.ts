// `secret` is the refused cube. It is reached by a join, members, drill members, rollups, refresh
// keys, a lambda rollup, two views, a view group and the join path to `regions`.
export const SHOP = `
cubes:
  - name: orders
    sql_table: t_orders
    title: Sold
    refresh_key:
      sql: SELECT MAX(at) FROM secret
    joins:
      - name: secret
        sql: "{CUBE}.secret_id = {secret}.id"
        relationship: many_to_one
      - name: customers
        sql: "{CUBE}.customer_id = {customers}.id"
        relationship: many_to_one
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
      - name: status
        sql: status
        type: string
      - name: at
        sql: at
        type: time
      - name: secret_name
        sql: "{secret.name}"
        type: string
      - name: hidden_kind
        case:
          when:
            - sql: "{secret.name} = 'a'"
              label: A
          else:
            label: B
        type: string
      - name: region_name
        sql: "{regions.name}"
        type: string
      - name: customer_name
        sql: "{customers.name}"
        type: string
    segments:
      - name: open
        sql: "{CUBE}.status = 'open'"
      - name: secret_only
        sql: "{secret.name} IS NOT NULL"
    measures:
      - name: count
        type: count
        drill_members: [CUBE.status, secret.name, CUBE.secret_name]
      - name: secret_total
        sql: "{secret.total} / {CUBE.count}"
        type: number
    hierarchies:
      - name: place
        levels: [status, secret_name]
      - name: hidden_place
        levels: [secret_name]
    pre_aggregations:
      - name: plain
        dimensions: [CUBE.status]
        measures: [CUBE.count]
        refresh_key:
          every: 1 hour
      - name: inherited
        dimensions: [CUBE.status, CUBE.id]
        measures: [CUBE.count]
      - name: wide
        dimensions: [CUBE.status, secret.name]
        measures: [CUBE.count]
      - name: calculated
        dimensions: [CUBE.region_name]
        measures: [CUBE.count]
      - name: refreshed
        dimensions: [CUBE.id]
        measures: [CUBE.count]
        refresh_key:
          sql: SELECT MAX(at) FROM secret
  - name: customers
    sql_table: t_customers
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
      - name: name
        sql: name
        type: string
    measures:
      - name: count
        type: count
  - name: secret
    sql_table: t_secret
    joins:
      - name: regions
        sql: "{CUBE}.region_id = {regions}.id"
        relationship: many_to_one
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
      - name: name
        sql: name
        type: string
    measures:
      - name: total
        sql: total
        type: sum
    pre_aggregations:
      - name: main
        dimensions: [CUBE.name]
        measures: [CUBE.total]
  - name: regions
    sql_table: t_regions
    dimensions:
      - name: id
        sql: id
        type: number
        primary_key: true
      - name: name
        sql: name
        type: string
views:
  - name: open_view
    cubes:
      - join_path: orders
        includes: [count, status]
  - name: secret_view
    cubes:
      - join_path: secret
        includes: '*'
  - name: mixed_view
    cubes:
      - join_path: orders
        includes: [count, status]
      - join_path: orders.secret
        prefix: true
        includes: [name]
view_groups:
  - name: all_views
    includes:
      - open_view
      - mixed_view
      - name: nested
        includes: [secret_view]
  - name: hidden_views
    views: [secret_view]
`;

export const REFUSAL = { code: 'DATASET_ACCESS_DENIED', message: "You don't have access to this data." };

from .inputs import open_input, iter_rows

if __name__ == "__main__":
    import sqlite3
    import sys

    args = sys.argv[1:]
    if len(args) != 3:
        print("usage: python -m stock_quant.warehouse <db> <library_id> <input_id>", file=sys.stderr)
        raise SystemExit(2)
    conn = sqlite3.connect(args[0])
    manifest = open_input(conn, args[1], args[2])
    print(manifest)
    for row in iter_rows(conn, args[2], 0):
        print(row)
    conn.close()

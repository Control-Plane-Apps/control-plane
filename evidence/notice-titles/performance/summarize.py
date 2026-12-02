import glob,json,statistics as st,sys
for path in sys.argv[1:]:
 d=json.load(open(path));print(path, d['loadAverage'], d['cold'], 'input',d['sampleInput'],'hz', d['writerStats']['hz'] if d['writerStats'] else 0)
 for kind in d['data']['candidate']:
  def m(xs): return tuple(round(sorted(xs)[int((len(xs)-1)*q)],3) for q in [.5,.95])
  print(kind,m(d['data']['base'][kind]),m(d['data']['candidate'][kind]))

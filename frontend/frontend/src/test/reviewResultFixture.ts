import type {ReviewResultFacts} from '../api/reviewCollections';

export function reviewResultFixture():ReviewResultFacts {
  return {source_state:'AVAILABLE',schema_version:1,review_id:'synthetic-review',complete:true,outcome:'FAIL',
    products:{status:'MISMATCH',complete:true,sheets_total:1,truncated:false,sheets:[{sheet_name:'当前清单',status:'MISMATCH',file_product_rows:3,
      file_unique_count:2,backend_record_count:3,backend_unique_count:2,matched_count:1,file_duplicate_count:1,backend_duplicate_count:1,
      missing_in_activity:{total:1,items:['0001'],truncated:false},extra_in_activity:{total:1,items:['0003'],truncated:false},
      file_duplicates:{total:1,items:[{code:'0001',count:2}],truncated:false},backend_duplicates:{total:1,items:[{code:'0003',count:2}],truncated:false},
      stage:{baseline_sheet:'上期基准',baseline_product_rows:1,baseline_unique_count:1,added_count:1}}]},
    labels:{status:'CONFLICT',complete:true,conflicts_total:1,observed_conflicts:1,truncated:false,
      conflicts:[{activity_ids:['P1','P2'],label:'合成活动标签',overlap_start:'2026-12-07T10:00:00+08:00',overlap_end:'2026-12-07T11:00:00+08:00',
        activities:[{activity_id:'P1',name:'合成活动一',start:'2026-12-07T09:00:00+08:00',end:'2026-12-07T11:00:00+08:00'},
          {activity_id:'P2',name:'合成活动二',start:'2026-12-07T10:00:00+08:00',end:'2026-12-07T12:00:00+08:00'}]}]}};
}

// Aggregate reference statistics only; no coupon identities or images.
export const DEFAULT_RULES={
  "通用": {
    "描述是否显示在推广领券页面": "否",
    "是否开启自叠加": "否",
    "是否与其它券叠加": "否",
    "是否特定券": "否",
    "是否参加常规促销": "是",
    "是否计算运费": "否",
    "是否计算分销提成": "是",
    "积分叠加使用": "否",
    "储值卡叠加使用": "否",
    "允许转赠": "否",
    "优惠券分享按钮": "否",
    "详情页显示领劵入口": "否",
    "前端隐藏优惠券面额区域": "是"
  },
  "折扣优惠券": {
    "是否折上折": "是"
  },
  "满减券": {
    "是否还原商品原价": "否"
  }
};
export const REFERENCE_SAMPLE={
  "sampleSize": 6,
  "types": {
    "折扣优惠券": 4,
    "满减券": 2
  },
  "fields": {
    "描述是否显示在推广领券页面": {
      "scope": "通用",
      "yes": 0,
      "no": 6,
      "blank": 0,
      "total": 6,
      "majority": "否",
      "share": 1,
      "byType": {
        "折扣优惠券": {
          "yes": 0,
          "no": 4,
          "blank": 0,
          "total": 4,
          "majority": "否",
          "share": 1
        },
        "满减券": {
          "yes": 0,
          "no": 2,
          "blank": 0,
          "total": 2,
          "majority": "否",
          "share": 1
        }
      }
    },
    "是否开启自叠加": {
      "scope": "通用",
      "yes": 1,
      "no": 5,
      "blank": 0,
      "total": 6,
      "majority": "否",
      "share": 0.8333333333333334,
      "byType": {
        "折扣优惠券": {
          "yes": 0,
          "no": 4,
          "blank": 0,
          "total": 4,
          "majority": "否",
          "share": 1
        },
        "满减券": {
          "yes": 1,
          "no": 1,
          "blank": 0,
          "total": 2,
          "majority": "",
          "share": 0.5
        }
      }
    },
    "是否与其它券叠加": {
      "scope": "通用",
      "yes": 0,
      "no": 6,
      "blank": 0,
      "total": 6,
      "majority": "否",
      "share": 1,
      "byType": {
        "折扣优惠券": {
          "yes": 0,
          "no": 4,
          "blank": 0,
          "total": 4,
          "majority": "否",
          "share": 1
        },
        "满减券": {
          "yes": 0,
          "no": 2,
          "blank": 0,
          "total": 2,
          "majority": "否",
          "share": 1
        }
      }
    },
    "是否特定券": {
      "scope": "通用",
      "yes": 0,
      "no": 6,
      "blank": 0,
      "total": 6,
      "majority": "否",
      "share": 1,
      "byType": {
        "折扣优惠券": {
          "yes": 0,
          "no": 4,
          "blank": 0,
          "total": 4,
          "majority": "否",
          "share": 1
        },
        "满减券": {
          "yes": 0,
          "no": 2,
          "blank": 0,
          "total": 2,
          "majority": "否",
          "share": 1
        }
      }
    },
    "是否参加常规促销": {
      "scope": "通用",
      "yes": 6,
      "no": 0,
      "blank": 0,
      "total": 6,
      "majority": "是",
      "share": 1,
      "byType": {
        "折扣优惠券": {
          "yes": 4,
          "no": 0,
          "blank": 0,
          "total": 4,
          "majority": "是",
          "share": 1
        },
        "满减券": {
          "yes": 2,
          "no": 0,
          "blank": 0,
          "total": 2,
          "majority": "是",
          "share": 1
        }
      }
    },
    "是否折上折": {
      "scope": "折扣优惠券",
      "yes": 4,
      "no": 0,
      "blank": 2,
      "total": 4,
      "majority": "是",
      "share": 1,
      "byType": {
        "折扣优惠券": {
          "yes": 4,
          "no": 0,
          "blank": 0,
          "total": 4,
          "majority": "是",
          "share": 1
        },
        "满减券": {
          "yes": 0,
          "no": 0,
          "blank": 2,
          "total": 0,
          "majority": "",
          "share": 0
        }
      }
    },
    "是否还原商品原价": {
      "scope": "满减券",
      "yes": 0,
      "no": 2,
      "blank": 4,
      "total": 2,
      "majority": "否",
      "share": 1,
      "byType": {
        "折扣优惠券": {
          "yes": 0,
          "no": 0,
          "blank": 4,
          "total": 0,
          "majority": "",
          "share": 0
        },
        "满减券": {
          "yes": 0,
          "no": 2,
          "blank": 0,
          "total": 2,
          "majority": "否",
          "share": 1
        }
      }
    },
    "是否计算运费": {
      "scope": "通用",
      "yes": 0,
      "no": 6,
      "blank": 0,
      "total": 6,
      "majority": "否",
      "share": 1,
      "byType": {
        "折扣优惠券": {
          "yes": 0,
          "no": 4,
          "blank": 0,
          "total": 4,
          "majority": "否",
          "share": 1
        },
        "满减券": {
          "yes": 0,
          "no": 2,
          "blank": 0,
          "total": 2,
          "majority": "否",
          "share": 1
        }
      }
    },
    "是否计算分销提成": {
      "scope": "通用",
      "yes": 6,
      "no": 0,
      "blank": 0,
      "total": 6,
      "majority": "是",
      "share": 1,
      "byType": {
        "折扣优惠券": {
          "yes": 4,
          "no": 0,
          "blank": 0,
          "total": 4,
          "majority": "是",
          "share": 1
        },
        "满减券": {
          "yes": 2,
          "no": 0,
          "blank": 0,
          "total": 2,
          "majority": "是",
          "share": 1
        }
      }
    },
    "积分叠加使用": {
      "scope": "通用",
      "yes": 0,
      "no": 6,
      "blank": 0,
      "total": 6,
      "majority": "否",
      "share": 1,
      "byType": {
        "折扣优惠券": {
          "yes": 0,
          "no": 4,
          "blank": 0,
          "total": 4,
          "majority": "否",
          "share": 1
        },
        "满减券": {
          "yes": 0,
          "no": 2,
          "blank": 0,
          "total": 2,
          "majority": "否",
          "share": 1
        }
      }
    },
    "储值卡叠加使用": {
      "scope": "通用",
      "yes": 0,
      "no": 6,
      "blank": 0,
      "total": 6,
      "majority": "否",
      "share": 1,
      "byType": {
        "折扣优惠券": {
          "yes": 0,
          "no": 4,
          "blank": 0,
          "total": 4,
          "majority": "否",
          "share": 1
        },
        "满减券": {
          "yes": 0,
          "no": 2,
          "blank": 0,
          "total": 2,
          "majority": "否",
          "share": 1
        }
      }
    },
    "允许转赠": {
      "scope": "通用",
      "yes": 0,
      "no": 6,
      "blank": 0,
      "total": 6,
      "majority": "否",
      "share": 1,
      "byType": {
        "折扣优惠券": {
          "yes": 0,
          "no": 4,
          "blank": 0,
          "total": 4,
          "majority": "否",
          "share": 1
        },
        "满减券": {
          "yes": 0,
          "no": 2,
          "blank": 0,
          "total": 2,
          "majority": "否",
          "share": 1
        }
      }
    },
    "优惠券分享按钮": {
      "scope": "通用",
      "yes": 0,
      "no": 6,
      "blank": 0,
      "total": 6,
      "majority": "否",
      "share": 1,
      "byType": {
        "折扣优惠券": {
          "yes": 0,
          "no": 4,
          "blank": 0,
          "total": 4,
          "majority": "否",
          "share": 1
        },
        "满减券": {
          "yes": 0,
          "no": 2,
          "blank": 0,
          "total": 2,
          "majority": "否",
          "share": 1
        }
      }
    },
    "详情页显示领劵入口": {
      "scope": "通用",
      "yes": 0,
      "no": 6,
      "blank": 0,
      "total": 6,
      "majority": "否",
      "share": 1,
      "byType": {
        "折扣优惠券": {
          "yes": 0,
          "no": 4,
          "blank": 0,
          "total": 4,
          "majority": "否",
          "share": 1
        },
        "满减券": {
          "yes": 0,
          "no": 2,
          "blank": 0,
          "total": 2,
          "majority": "否",
          "share": 1
        }
      }
    },
    "前端隐藏优惠券面额区域": {
      "scope": "通用",
      "yes": 6,
      "no": 0,
      "blank": 0,
      "total": 6,
      "majority": "是",
      "share": 1,
      "byType": {
        "折扣优惠券": {
          "yes": 4,
          "no": 0,
          "blank": 0,
          "total": 4,
          "majority": "是",
          "share": 1
        },
        "满减券": {
          "yes": 2,
          "no": 0,
          "blank": 0,
          "total": 2,
          "majority": "是",
          "share": 1
        }
      }
    }
  }
};
